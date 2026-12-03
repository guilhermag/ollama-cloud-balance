import { redactSecret } from './balance-client.ts'
import type { BalanceError, BalanceErrorKind, BalanceFetchResult, ParsedBalance } from './balance-client.ts'

export type BalanceState = {
  status: 'idle' | 'fresh' | 'stale' | 'error'
  lastBalance: ParsedBalance | null
  lastUpdatedAt: number | null
  lastError: BalanceError | null
}

export type StatusBarUpdatePayload = {
  id: string
  text: string
  icon: 'cloud'
  tone: 'neutral' | 'warning' | 'danger'
  tooltip: string
}

export function createInitialBalanceState(): BalanceState {
  return { status: 'idle', lastBalance: null, lastUpdatedAt: null, lastError: null }
}

export function applyBalanceResult(state: BalanceState, result: BalanceFetchResult, nowMs = Date.now()): BalanceState {
  if (result.ok) {
    return { status: 'fresh', lastBalance: result.balance, lastUpdatedAt: nowMs, lastError: null }
  }
  return { ...state, status: state.lastBalance === null ? 'error' : 'stale', lastError: result.error }
}

const usd = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

export function formatUsd(amount: number): string {
  return `US$ ${usd.format(amount === 0 ? 0 : amount)}`
}

export function formatBalanceText(balance: ParsedBalance): string {
  const included = balance.kind === 'monthly'
    ? formatUsd(balance.balanceUsd)
    : `sessão ${Math.round(balance.session.remainingPercent)}% · semana ${Math.round(balance.weekly.remainingPercent)}%`
  const extra = balance.purchasedUsd !== undefined && balance.purchasedUsd > 0
    ? ` · extra ${formatUsd(balance.purchasedUsd)}`
    : ''
  return `Ollama · ${included}${extra}`
}

const errorLabels: Partial<Record<BalanceErrorKind, string>> = {
  missing_key: 'sem chave',
  invalid_key: 'chave inválida',
  account_suspended: 'conta suspensa',
  rate_limited: 'limite atingido',
  service_unavailable: 'indisponível',
}

const errorReasons: Record<BalanceErrorKind, string> = {
  missing_key: 'Chave de API ausente',
  invalid_request: 'Solicitação inválida',
  invalid_key: 'Chave inválida ou expirada',
  account_suspended: 'Conta suspensa',
  rate_limited: 'Limite de consultas atingido',
  service_unavailable: 'Consulta de saldo temporariamente indisponível',
  server_error: 'Erro no servidor',
  http_error: 'Falha HTTP',
  redirect_blocked: 'Redirecionamento bloqueado',
  network_error: 'Falha de rede',
  invalid_payload: 'Resposta de saldo inválida',
}

function formatErrorShortText(error: BalanceError): string {
  return `Ollama · ${errorLabels[error.kind] ?? 'erro'}`
}

function formatErrorReason(error: BalanceError): string {
  const reason = errorReasons[error.kind]
  const detail = redactSecret(error.message)
  const retry = error.retryAfterSeconds === undefined
    ? ''
    : ` Tente novamente em ${error.retryAfterSeconds} s.`
  return `${reason} · ${detail}${retry}`
}

export function formatBalanceTooltip(state: BalanceState): string {
  const lines: string[] = []
  const balance = state.lastBalance
  if (balance?.kind === 'monthly') {
    lines.push(`Saldo incluído · ${formatUsd(balance.balanceUsd)}`)
    if (balance.allowanceUsd !== undefined) lines.push(`Franquia · ${formatUsd(balance.allowanceUsd)}`)
    if (balance.period) lines.push(`Período · ${balance.period.from} a ${balance.period.until}`)
  } else if (balance?.kind === 'legacy') {
    lines.push(`Sessão · ${Math.round(balance.session.remainingPercent)}%`)
    if (balance.session.resetsAt) lines.push(`Renovação da sessão · ${balance.session.resetsAt}`)
    lines.push(`Semana · ${Math.round(balance.weekly.remainingPercent)}%`)
    if (balance.weekly.resetsAt) lines.push(`Renovação semanal · ${balance.weekly.resetsAt}`)
  }
  if (balance?.purchasedUsd !== undefined) lines.push(`Créditos extras · ${formatUsd(balance.purchasedUsd)}`)
  if (state.lastUpdatedAt !== null) {
    lines.push(`Última atualização (UTC) · ${new Date(state.lastUpdatedAt).toISOString()}`)
  }
  if (state.status === 'stale') lines.push('Saldo desatualizado.')
  if (state.lastError) lines.push(formatErrorReason(state.lastError))
  lines.push('Clique para atualizar.')
  return redactSecret(lines.join('\n'))
}

export function formatStatusBarUpdate(state: BalanceState, itemId = 'balance'): StatusBarUpdatePayload {
  const payload: StatusBarUpdatePayload = {
    id: itemId,
    text: 'Ollama · ...',
    icon: 'cloud',
    tone: 'neutral',
    tooltip: formatBalanceTooltip(state),
  }
  if (state.status === 'error' && state.lastError) {
    const { kind } = state.lastError
    payload.text = formatErrorShortText(state.lastError)
    payload.tone = kind === 'missing_key' || kind === 'rate_limited' || kind === 'service_unavailable'
      ? 'warning'
      : 'danger'
  } else if (state.lastBalance) {
    payload.text = formatBalanceText(state.lastBalance)
    if (state.status === 'stale') {
      payload.text += ' · desatualizado'
      payload.tone = 'warning'
    }
  }
  return payload
}
