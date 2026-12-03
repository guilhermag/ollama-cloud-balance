import type { BalanceState, StatusBarUpdatePayload } from './balance-formatter.ts'

export const OLLAMA_API_KEY_SECRET = 'OLLAMA_API_KEY'

export type KeySource = 'secrets' | 'env' | 'none'

export type BalancePanelStatus = {
  keySource: KeySource
  status: BalanceState['status']
  statusText: string
  tone: StatusBarUpdatePayload['tone']
  detail: string
  lastUpdatedAt: number | null
}

declare module 'orca' {
  interface PluginRequests {
    'balance.getStatus': { output: BalancePanelStatus }
    'balance.refresh': { input: { reset?: boolean } | undefined; output: BalancePanelStatus }
  }
  interface PluginPanelEvents {
    'balance.updated': BalancePanelStatus
  }
}
