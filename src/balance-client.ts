declare const process: { readonly env?: Record<string, string | undefined> } | undefined

export const OLLAMA_BALANCE_URL = 'https://ollama.com/api/balance'

export type BalanceErrorKind =
  | 'missing_key'
  | 'invalid_request'
  | 'invalid_key'
  | 'account_suspended'
  | 'rate_limited'
  | 'service_unavailable'
  | 'server_error'
  | 'http_error'
  | 'redirect_blocked'
  | 'network_error'
  | 'invalid_payload'

export type BalanceError = {
  kind: BalanceErrorKind
  message: string
  status?: number
  retryAfterSeconds?: number
}

type UsageWindow = { remainingPercent: number; resetsAt?: string }

export type ParsedBalance = (
  | { kind: 'monthly'; balanceUsd: number; allowanceUsd?: number; period?: { from: string; until: string } }
  | { kind: 'legacy'; session: UsageWindow; weekly: UsageWindow }
) & { purchasedUsd?: number }

export type BalanceFetchResult = { ok: true; balance: ParsedBalance } | { ok: false; error: BalanceError }

type BalanceResponse = Pick<Response, 'status' | 'redirected' | 'url' | 'headers' | 'json'>
export type FetchLike = (url: string, init: RequestInit) => Promise<BalanceResponse>

type FetchBalanceOptions = {
  apiKey?: string | null
  env?: Record<string, string | undefined>
  fetch?: FetchLike
  signal?: AbortSignal
  nowMs?: number
}

export function normalizeApiKey(value?: string | null): string | undefined {
  return value?.trim() || undefined
}

export function getOllamaApiKey(
  env = typeof process === 'undefined' ? undefined : process?.env,
): string | undefined {
  return normalizeApiKey(env?.OLLAMA_API_KEY)
}

export function assertAllowedBalanceUrl(rawUrl: string): void {
  if (rawUrl !== OLLAMA_BALANCE_URL) throw new Error('URL de saldo fora do destino permitido.')
}

export function redactSecret(text: string, apiKey?: string): string {
  const withoutBearer = text.replace(/\bBearer\s+\S+/gi, '[REDACTED]')
  return apiKey ? withoutBearer.split(apiKey).join('[REDACTED]') : withoutBearer
}

const gmtHttpDateFormats = [
  /^[A-Z]{3}, \d{2} [A-Z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/i,
  /^[A-Z]+, \d{2}-[A-Z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT$/i,
]
const asctimeHttpDate = /^[A-Z]{3} [A-Z]{3} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/i

export function parseRetryAfter(headerValue: string | null | undefined, nowMs = Date.now()): number | undefined {
  const value = headerValue?.trim()
  if (!value) return undefined

  if (/^\d+$/.test(value)) {
    const seconds = Number(value)
    return Number.isFinite(seconds) ? Math.max(1, seconds) : undefined
  }
  const asctime = asctimeHttpDate.test(value)
  if (!asctime && !gmtHttpDateFormats.some(format => format.test(value))) return undefined

  const target = Date.parse(asctime ? `${value} GMT` : value)
  return Number.isFinite(target) ? Math.max(1, Math.ceil((target - nowMs) / 1000)) : undefined
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
}

function isAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function parseUsageWindow(value: unknown, apiKey?: string): UsageWindow | undefined {
  const window = asRecord(value)
  if (!window || !isAmount(window.remaining_percent)) return undefined
  const resetsAt = window.resets_at
  if (resetsAt !== undefined && typeof resetsAt !== 'string') return undefined
  return {
    remainingPercent: window.remaining_percent,
    resetsAt: resetsAt === undefined ? undefined : redactSecret(resetsAt, apiKey),
  }
}

export function parseBalancePayload(value: unknown, apiKey?: string): ParsedBalance | undefined {
  const payload = asRecord(value)
  const included = asRecord(payload?.included)
  if (!included) return undefined

  let purchasedUsd: number | undefined
  if (payload?.purchased !== undefined) {
    const purchased = asRecord(payload.purchased)
    if (!purchased || (purchased.balance_usd !== undefined && !isAmount(purchased.balance_usd))) return undefined
    purchasedUsd = purchased.balance_usd
  }

  if (included.balance_usd !== undefined) {
    const { balance_usd: balanceUsd, allowance_usd: allowanceUsd } = included
    if (!isAmount(balanceUsd) || (allowanceUsd !== undefined && !isAmount(allowanceUsd))) return undefined

    let period: { from: string; until: string } | undefined
    if (included.period !== undefined) {
      const rawPeriod = asRecord(included.period)
      if (typeof rawPeriod?.from !== 'string' || typeof rawPeriod.until !== 'string') return undefined
      period = { from: redactSecret(rawPeriod.from, apiKey), until: redactSecret(rawPeriod.until, apiKey) }
    }
    return { kind: 'monthly', balanceUsd, allowanceUsd, period, purchasedUsd }
  }

  const session = parseUsageWindow(included.session, apiKey)
  const weekly = parseUsageWindow(included.weekly, apiKey)
  if (!session || !weekly) return undefined
  return { kind: 'legacy', session, weekly, purchasedUsd }
}

const knownHttpErrors: Partial<Record<number, BalanceErrorKind>> = {
  400: 'invalid_request',
  401: 'invalid_key',
  403: 'account_suspended',
  429: 'rate_limited',
  503: 'service_unavailable',
}

export async function fetchBalance(options: FetchBalanceOptions = {}): Promise<BalanceFetchResult> {
  const apiKey = normalizeApiKey(options.apiKey) ?? getOllamaApiKey(options.env)
  if (!apiKey) {
    return {
      ok: false,
      error: {
        kind: 'missing_key',
        message: 'Configure a chave no painel Ollama Cloud Balance ou em OLLAMA_API_KEY.',
      },
    }
  }

  const url = OLLAMA_BALANCE_URL
  assertAllowedBalanceUrl(url)

  let response: BalanceResponse
  try {
    const fetcher = options.fetch ?? globalThis.fetch
    response = await fetcher(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      redirect: 'error',
      signal: options.signal,
    })
  } catch (error) {
    const causeMessage = error instanceof TypeError && asRecord(error.cause)?.message
    const redirect = error instanceof TypeError &&
      (/redirect/i.test(error.message) || (typeof causeMessage === 'string' && /redirect/i.test(causeMessage)))
    const kind = redirect ? 'redirect_blocked' : 'network_error'
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: { kind, message: redactSecret(message, apiKey) } }
  }

  if (response.redirected || (response.url && response.url !== url)) {
    return { ok: false, error: { kind: 'redirect_blocked', message: 'Redirecionamento bloqueado.' } }
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    // An unreadable body still allows classification by HTTP status.
  }

  const { status } = response
  if (status !== 200) {
    const kind = knownHttpErrors[status] ?? (status >= 500 && status < 600 ? 'server_error' : 'http_error')
    const detail = asRecord(payload)?.error
    const error: BalanceError = {
      kind,
      status,
      message: redactSecret(typeof detail === 'string' && detail.trim() ? detail : `HTTP ${status}`, apiKey),
    }
    if (kind === 'rate_limited') {
      error.retryAfterSeconds = parseRetryAfter(response.headers.get('Retry-After'), options.nowMs)
    }
    return { ok: false, error }
  }

  const balance = parseBalancePayload(payload, apiKey)
  if (balance) return { ok: true, balance }
  return { ok: false, error: { kind: 'invalid_payload', message: 'Resposta de saldo inválida.' } }
}
