import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Field,
  Heading,
  host,
  Input,
  KeyValue,
  plugin,
  read,
  Row,
  secrets,
  set,
  Stack,
  Text,
} from 'orca'
import type { KeyValueItem, PanelContext, Tone } from 'orca'
import { redactSecret } from './balance-client.ts'
import { OLLAMA_API_KEY_SECRET } from './protocol.ts'
import type { BalancePanelStatus, KeySource } from './protocol.ts'

type ProtectionState = 'checking' | 'os-keyring' | 'unavailable' | 'denied'
type Feedback = { tone: Tone; message: string } | null

const apiKeyInput = atom('')
const protectionStatus = atom<ProtectionState>('checking')
const panelStatus = atom<BalancePanelStatus | null>(null)
const busy = atom(false)
const feedback = atom<Feedback>(null)

function isHostErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  )
}

function formatSafeError(error: unknown, secret?: string): string {
  const raw = error instanceof Error ? error.message : String(error)
  return redactSecret(raw, secret)
}

function formatKeySource(source: KeySource): string {
  switch (source) {
    case 'secrets':
      return 'OS keyring (secrets:own)'
    case 'env':
      return 'Environment variable (OLLAMA_API_KEY)'
    case 'none':
      return 'Not configured'
  }
}

function formatProtection(protection: ProtectionState): string {
  switch (protection) {
    case 'checking':
      return 'Checking...'
    case 'os-keyring':
      return 'OS keyring'
    case 'unavailable':
      return 'Unavailable'
    case 'denied':
      return 'Permission denied'
  }
}

async function loadInitialState(ctx: PanelContext): Promise<void> {
  const protectionPromise = (async () => {
    if (!host.has('secrets.protection')) {
      if (!ctx.signal.aborted) set(protectionStatus, 'unavailable')
      return
    }
    try {
      const result = await host.call('secrets.protection', undefined, { signal: ctx.signal })
      if (!ctx.signal.aborted) set(protectionStatus, result.status)
    } catch (error) {
      if (ctx.signal.aborted) return
      set(protectionStatus, isHostErrorCode(error, 'capability_denied') ? 'denied' : 'unavailable')
    }
  })()

  const statusPromise = (async () => {
    try {
      const next = await plugin.request('balance.getStatus', undefined, { signal: ctx.signal })
      if (!ctx.signal.aborted) set(panelStatus, next)
    } catch (error) {
      if (ctx.signal.aborted) return
      set(feedback, {
        tone: 'warning',
        message: `Could not load worker status: ${formatSafeError(error)}`,
      })
    }
  })()

  await Promise.all([protectionPromise, statusPromise])
}

async function saveKey(): Promise<void> {
  if (read(busy)) return
  const trimmed = read(apiKeyInput).trim()
  if (!trimmed) {
    set(feedback, { tone: 'warning', message: 'Enter an Ollama API key before saving.' })
    return
  }

  const protection = read(protectionStatus)
  if (protection === 'unavailable' || protection === 'denied') {
    set(feedback, {
      tone: 'danger',
      message:
        protection === 'denied'
          ? 'Grant the secrets:own permission in Orca before saving your API key.'
          : 'OS keyring encryption is unavailable on this host. Configure OLLAMA_API_KEY in the environment instead.',
    })
    return
  }

  set(busy, true)
  set(feedback, null)
  try {
    await secrets.set(OLLAMA_API_KEY_SECRET, trimmed)
    set(apiKeyInput, '')
    const next = await plugin.request('balance.refresh', { reset: true })
    set(panelStatus, next)
    set(feedback, {
      tone: 'success',
      message: 'API key saved to the OS keyring and balance refreshed.',
    })
  } catch (error) {
    const denied = isHostErrorCode(error, 'capability_denied')
    if (denied) set(protectionStatus, 'denied')
    set(feedback, {
      tone: 'danger',
      message: denied
        ? 'Grant the secrets:own permission in Orca to store your API key.'
        : `Failed to save API key: ${formatSafeError(error, trimmed)}`,
    })
  } finally {
    set(busy, false)
  }
}

async function clearKey(): Promise<void> {
  if (read(busy)) return
  if (read(protectionStatus) === 'denied') {
    set(feedback, {
      tone: 'danger',
      message: 'Grant the secrets:own permission in Orca to manage your stored API key.',
    })
    return
  }

  set(busy, true)
  set(feedback, null)
  try {
    await secrets.delete(OLLAMA_API_KEY_SECRET)
    set(apiKeyInput, '')
    const next = await plugin.request('balance.refresh', { reset: true })
    set(panelStatus, next)
    set(feedback, {
      tone: 'success',
      message: 'Saved API key removed and balance refreshed.',
    })
  } catch (error) {
    const denied = isHostErrorCode(error, 'capability_denied')
    if (denied) set(protectionStatus, 'denied')
    set(feedback, {
      tone: 'danger',
      message: denied
        ? 'Grant the secrets:own permission in Orca to clear your API key.'
        : `Failed to clear API key: ${formatSafeError(error)}`,
    })
  } finally {
    set(busy, false)
  }
}

async function refreshBalance(): Promise<void> {
  if (read(busy)) return
  set(busy, true)
  set(feedback, null)
  try {
    const next = await plugin.request('balance.refresh')
    set(panelStatus, next)
  } catch (error) {
    set(feedback, {
      tone: 'danger',
      message: `Failed to refresh balance: ${formatSafeError(error)}`,
    })
  } finally {
    set(busy, false)
  }
}

export function setup(ctx: PanelContext): void {
  set(apiKeyInput, '')
  set(protectionStatus, 'checking')
  set(panelStatus, null)
  set(busy, false)
  set(feedback, null)

  ctx.subscriptions.push(
    plugin.on('balance.updated', next => {
      set(panelStatus, next)
    }),
  )

  void loadInitialState(ctx)
}

export default function OllamaBalancePanel() {
  const status = read(panelStatus)
  const protection = read(protectionStatus)
  const isBusy = read(busy)
  const currentInput = read(apiKeyInput)
  const currentFeedback = read(feedback)

  const saveDisabled = isBusy || protection === 'unavailable' || protection === 'denied'

  const statusItems: KeyValueItem[] = [
    {
      label: 'Balance',
      value: status?.statusText ?? 'Loading...',
      tone: status?.tone ?? 'neutral',
    },
    {
      label: 'Key source',
      value: formatKeySource(status?.keySource ?? 'none'),
    },
    {
      label: 'Encryption',
      value: formatProtection(protection),
      tone: protection === 'unavailable' ? 'warning' : protection === 'denied' ? 'danger' : 'neutral',
    },
  ]

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="sm" wrap>
        <Heading level={2}>Ollama Cloud Balance</Heading>
        <Badge tone={status?.tone ?? 'neutral'}>{status?.statusText ?? 'Loading...'}</Badge>
      </Row>

      <Card title="Status">
        <Stack gap="sm">
          <KeyValue label="Balance status" items={statusItems} />
          {status?.detail ? (
            <Text muted size="xs">
              {status.detail}
            </Text>
          ) : null}
        </Stack>
      </Card>

      {protection === 'unavailable' ? (
        <Callout tone="warning" title="OS keyring unavailable" icon="warning">
          Orca cannot encrypt secrets at rest on this system. Set OLLAMA_API_KEY in the process environment instead.
        </Callout>
      ) : null}

      {protection === 'denied' ? (
        <Callout tone="warning" title="Secrets permission required" icon="warning">
          Approve the secrets:own capability for this plugin in Orca Settings to store or update an API key.
        </Callout>
      ) : null}

      <Field
        label="Ollama API key"
        description="Stored encrypted in your OS keyring via Orca secrets:own."
      >
        <Input
          label="Ollama API key"
          labelHidden
          type="password"
          value={currentInput}
          placeholder="Paste your Ollama Cloud API key"
          disabled={isBusy}
          onChange={value => set(apiKeyInput, value)}
          onSubmit={value => {
            set(apiKeyInput, value)
            void saveKey()
          }}
        />
      </Field>

      <Row gap="sm" wrap>
        <Button
          variant="solid"
          tone="accent"
          icon="check"
          disabled={saveDisabled}
          onPress={() => void saveKey()}
        >
          Save
        </Button>
        <Button
          variant="outline"
          tone="neutral"
          icon="refresh"
          disabled={isBusy}
          onPress={() => void refreshBalance()}
        >
          Refresh
        </Button>
        <Button
          variant="outline"
          tone="danger"
          icon="delete"
          disabled={isBusy || protection === 'denied'}
          onPress={() => void clearKey()}
        >
          Clear
        </Button>
      </Row>

      {currentFeedback ? (
        <Callout tone={currentFeedback.tone}>
          {currentFeedback.message}
        </Callout>
      ) : null}

      <Text muted size="xs">
        Keys are encrypted at rest and never displayed after saving.
      </Text>
    </Stack>
  )
}
