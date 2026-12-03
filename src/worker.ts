
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { fetchBalance, getOllamaApiKey, normalizeApiKey, redactSecret } from './balance-client.ts'
import type { BalanceFetchResult, FetchLike } from './balance-client.ts'
import { applyBalanceResult, createInitialBalanceState, formatStatusBarUpdate } from './balance-formatter.ts'
import type { BalanceState } from './balance-formatter.ts'
import { OLLAMA_API_KEY_SECRET } from './protocol.ts'
import type { BalancePanelStatus, KeySource } from './protocol.ts'

const POLL_INTERVAL_MS = 60_000
const REQUEST_TIMEOUT_MS = 15_000
const MAX_TIMEOUT_MS = 2_147_483_647
const COMMAND_ID = 'refresh-balance'
const STATUS_BAR_ITEM_ID = 'balance'

type TimerHandle = ReturnType<typeof setTimeout>

type WorkerDependencies = {
  env?: Record<string, string | undefined>
  fetch?: FetchLike
  now?: () => number
  setTimeout?: (fn: () => void, ms: number) => TimerHandle
  clearTimeout?: (handle: TimerHandle) => void
  pollIntervalMs?: number
  requestTimeoutMs?: number
}

type WorkerRuntime = {
  orca: OrcaWorkerApi
  deps: WorkerDependencies & Required<Omit<WorkerDependencies, 'env' | 'fetch'>>
  state: BalanceState
  keySource: KeySource
  activeApiKey?: string
  disposed: boolean
  inFlight: Promise<string> | null
  supersededRun: Promise<string> | null
  pollTimer: TimerHandle | null
  timeoutTimer: TimerHandle | null
  activeController: AbortController | null
  commandDisposable: Disposable | null
  panelDisposables: Disposable[]
}

let configuredDependencies: WorkerDependencies = {}
let activeRuntime: WorkerRuntime | null = null

export function configureWorker(deps: WorkerDependencies = {}): void {
  configuredDependencies = deps
}

function currentText(runtime: WorkerRuntime): string {
  return formatStatusBarUpdate(runtime.state, STATUS_BAR_ITEM_ID).text
}

function buildPanelStatus(runtime: WorkerRuntime): BalancePanelStatus {
  const update = formatStatusBarUpdate(runtime.state, STATUS_BAR_ITEM_ID)
  return {
    keySource: runtime.keySource,
    status: runtime.state.status,
    statusText: update.text,
    tone: update.tone,
    detail: update.tooltip,
    lastUpdatedAt: runtime.state.lastUpdatedAt,
  }
}

function logError(runtime: WorkerRuntime, error: unknown, apiKey?: string): void {
  const message = error instanceof Error ? error.message : String(error)
  const keys = new Set<string>()
  for (const candidate of [apiKey, runtime.activeApiKey, getOllamaApiKey(runtime.deps.env)]) {
    const normalized = normalizeApiKey(candidate)
    if (normalized) keys.add(normalized)
  }
  let redacted = redactSecret(message)
  for (const key of keys) {
    redacted = redactSecret(redacted, key)
  }
  runtime.orca.log(redacted)
}

async function resolveApiKey(
  runtime: WorkerRuntime,
): Promise<{ apiKey: string | undefined; source: KeySource }> {
  if (runtime.orca.grantedCapabilities.includes('secrets:own')) {
    try {
      const stored = normalizeApiKey(await runtime.orca.secrets.get(OLLAMA_API_KEY_SECRET))
      if (stored) return { apiKey: stored, source: 'secrets' }
    } catch (error) {
      if (!runtime.disposed) logError(runtime, error, getOllamaApiKey(runtime.deps.env))
    }
  }
  const envKey = getOllamaApiKey(runtime.deps.env)
  if (envKey) return { apiKey: envKey, source: 'env' }
  return { apiKey: undefined, source: 'none' }
}

function computePollDelayMs(result: BalanceFetchResult, pollIntervalMs: number): number {
  if (!result.ok && result.error.kind === 'rate_limited' && result.error.retryAfterSeconds !== undefined) {
    return Math.min(MAX_TIMEOUT_MS, Math.max(pollIntervalMs, result.error.retryAfterSeconds * 1000))
  }
  return pollIntervalMs
}

function clearPollTimer(runtime: WorkerRuntime): void {
  if (runtime.pollTimer !== null) {
    runtime.deps.clearTimeout(runtime.pollTimer)
    runtime.pollTimer = null
  }
}

function clearRequestTimeout(runtime: WorkerRuntime, handle: TimerHandle | null): void {
  if (handle !== null && runtime.timeoutTimer === handle) {
    runtime.deps.clearTimeout(handle)
    runtime.timeoutTimer = null
  }
}

function schedulePoll(runtime: WorkerRuntime, delayMs: number): void {
  clearPollTimer(runtime)
  if (runtime.disposed) return
  runtime.pollTimer = runtime.deps.setTimeout(() => {
    runtime.pollTimer = null
    if (runtime.disposed) return
    void executeRefresh(runtime)
  }, delayMs)
}

function executeRefresh(runtime: WorkerRuntime): Promise<string> {
  if (runtime.disposed) return Promise.resolve(currentText(runtime))
  if (runtime.inFlight) return runtime.inFlight
  clearPollTimer(runtime)

  const { deps, orca } = runtime
  const run = (async (): Promise<string> => {
    // Publish inFlight before any dependency can throw and trigger cleanup.
    await Promise.resolve()
    let nextDelayMs = deps.pollIntervalMs
    let controller: AbortController | null = null
    let timeoutTimer: TimerHandle | null = null
    try {
      if (runtime.disposed || runtime.supersededRun === run) return currentText(runtime)

      const { apiKey, source } = await resolveApiKey(runtime)
      if (runtime.disposed || runtime.supersededRun === run) return currentText(runtime)
      runtime.keySource = source
      runtime.activeApiKey = apiKey

      const requestController = new AbortController()
      controller = runtime.activeController = requestController
      if (deps.requestTimeoutMs > 0) {
        timeoutTimer = deps.setTimeout(() => requestController.abort(), deps.requestTimeoutMs)
        runtime.timeoutTimer = timeoutTimer
      }

      const result = await fetchBalance({
        apiKey,
        env: deps.env,
        fetch: deps.fetch,
        signal: requestController.signal,
        nowMs: deps.now(),
      })
      clearRequestTimeout(runtime, timeoutTimer)
      if (runtime.activeController === controller) runtime.activeController = null
      if (runtime.disposed || runtime.supersededRun === run) return currentText(runtime)

      runtime.state = applyBalanceResult(runtime.state, result, deps.now())
      if (!result.ok) logError(runtime, result.error.message, apiKey)
      const payload = formatStatusBarUpdate(runtime.state, STATUS_BAR_ITEM_ID)
      try {
        await orca.host.call('statusBar.update', payload)
      } catch (error) {
        if (!runtime.disposed && runtime.supersededRun !== run) logError(runtime, error, apiKey)
      }
      if (runtime.disposed || runtime.supersededRun === run) return payload.text

      try {
        orca.panels.post('balance.updated', buildPanelStatus(runtime))
      } catch (error) {
        if (!runtime.disposed) logError(runtime, error, apiKey)
      }

      nextDelayMs = computePollDelayMs(result, deps.pollIntervalMs)
      return payload.text
    } catch (error) {
      if (!runtime.disposed && runtime.supersededRun !== run) logError(runtime, error)
      return currentText(runtime)
    } finally {
      clearRequestTimeout(runtime, timeoutTimer)
      if (controller !== null && runtime.activeController === controller) runtime.activeController = null
      const wasSuperseded = runtime.supersededRun === run
      if (wasSuperseded) runtime.supersededRun = null
      if (runtime.inFlight === run) runtime.inFlight = null
      if (!runtime.disposed && !wasSuperseded) schedulePoll(runtime, nextDelayMs)
    }
  })()
  runtime.inFlight = run
  return run
}

async function forceRefresh(
  runtime: WorkerRuntime,
  options: { reset?: boolean } = {},
): Promise<BalancePanelStatus> {
  if (runtime.disposed) return buildPanelStatus(runtime)
  if (runtime.inFlight) {
    runtime.supersededRun = runtime.inFlight
    runtime.activeController?.abort()
    await runtime.inFlight.catch(() => undefined)
  }
  if (runtime.disposed) return buildPanelStatus(runtime)
  if (options.reset) {
    runtime.state = createInitialBalanceState()
    runtime.keySource = 'none'
    runtime.activeApiKey = undefined
  }
  await executeRefresh(runtime)
  return buildPanelStatus(runtime)
}

export default function activate(orca: OrcaWorkerApi): void {
  deactivate()
  const deps = configuredDependencies
  const runtime: WorkerRuntime = {
    orca,
    deps: {
      env: deps.env === undefined ? undefined : { ...deps.env },
      fetch: deps.fetch,
      now: deps.now ?? Date.now,
      setTimeout: deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimeout: deps.clearTimeout ?? (handle => clearTimeout(handle)),
      pollIntervalMs: deps.pollIntervalMs ?? POLL_INTERVAL_MS,
      requestTimeoutMs: deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
    },
    state: createInitialBalanceState(),
    keySource: 'none',
    activeApiKey: undefined,
    disposed: false,
    inFlight: null,
    supersededRun: null,
    pollTimer: null,
    timeoutTimer: null,
    activeController: null,
    commandDisposable: null,
    panelDisposables: [],
  }
  runtime.commandDisposable = orca.commands.register(COMMAND_ID, (_args, context) => {
    if (context.signal.aborted) return currentText(runtime)
    return executeRefresh(runtime)
  })
  runtime.panelDisposables = [
    orca.panels.handle('balance.getStatus', (_input, context) => {
      if (context.signal.aborted) return buildPanelStatus(runtime)
      return buildPanelStatus(runtime)
    }),
    orca.panels.handle('balance.refresh', (input, context) => {
      if (context.signal.aborted) return buildPanelStatus(runtime)
      return forceRefresh(runtime, input ?? {})
    }),
  ]
  activeRuntime = runtime
  void executeRefresh(runtime)
}

export function deactivate(): void {
  const runtime = activeRuntime
  if (!runtime) return
  runtime.disposed = true
  clearPollTimer(runtime)
  clearRequestTimeout(runtime, runtime.timeoutTimer)
  runtime.activeController?.abort()
  runtime.activeController = null
  runtime.commandDisposable?.dispose()
  for (const disposable of runtime.panelDisposables) {
    disposable.dispose()
  }
  runtime.panelDisposables = []
  activeRuntime = null
}
