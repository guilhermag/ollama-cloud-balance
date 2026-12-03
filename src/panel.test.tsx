import { afterEach, assert, describe, hostError, mockHost, mount, test } from 'orca/testing'
import type { TestPanel } from 'orca/testing'
import type { BalancePanelStatus } from './protocol.ts'
import * as panelModule from './panel.tsx'

let view: TestPanel | undefined

function makeStatus(overrides: Partial<BalancePanelStatus> = {}): BalancePanelStatus {
  return {
    keySource: 'none',
    status: 'error',
    statusText: 'Ollama · sem chave',
    tone: 'warning',
    detail: 'Chave de API ausente · Configure a chave no painel Ollama Cloud Balance ou em OLLAMA_API_KEY.',
    lastUpdatedAt: null,
    ...overrides,
  }
}

afterEach(async () => {
  await view?.unmount()
  view = undefined
})

describe('Ollama Cloud Balance panel', () => {
  test('renders worker status from balance.getStatus and updates on balance.updated', async () => {
    const host = mockHost({
      requests: {
        'balance.getStatus': makeStatus(),
      },
    })
    view = await mount(panelModule, { host })

    assert.equal(view.errors.length, 0)
    assert.equal(view.warnings.length, 0)
    assert.equal(view.refusals.length, 0)
    assert.ok(view.find({ type: 'Badge', text: 'Ollama · sem chave' }))

    await view.post('balance.updated', makeStatus({
      keySource: 'secrets',
      status: 'fresh',
      statusText: 'Ollama · US$ 12,40',
      tone: 'neutral',
      detail: 'Saldo incluído · US$ 12,40',
      lastUpdatedAt: 1_700_000_000_000,
    }))

    assert.ok(view.find({ type: 'Badge', text: 'Ollama · US$ 12,40' }))
    assert.ok(JSON.stringify(view.tree()).includes('OS keyring (secrets:own)'))
    assert.equal(view.errors.length, 0)
    assert.equal(view.warnings.length, 0)
    assert.equal(view.refusals.length, 0)
  })

  test('validates empty or whitespace input without writing to secrets', async () => {
    const host = mockHost({
      requests: {
        'balance.getStatus': makeStatus(),
      },
    })
    view = await mount(panelModule, { host })

    const input = view.find({ type: 'Input', label: 'Ollama API key' })!
    await view.type(input, '   ')
    await view.press({ type: 'Button', text: 'Save' })

    assert.equal(host.callsOf('secrets.set').length, 0)
    assert.equal(host.data().secrets.OLLAMA_API_KEY, undefined)
    assert.ok(view.find({ type: 'Callout', text: /Enter an Ollama API key before saving\./ }))
    assert.equal(view.errors.length, 0)
    assert.equal(view.warnings.length, 0)
    assert.equal(view.refusals.length, 0)
  })

  test('saves trimmed key to secrets:own, clears input, refreshes worker, and never leaks secret', async () => {
    const secret = 'sk-panel-secret-999'
    const refreshedStatus = makeStatus({
      keySource: 'secrets',
      status: 'fresh',
      statusText: 'Ollama · US$ 25,00',
      tone: 'neutral',
      detail: 'Saldo incluído · US$ 25,00',
      lastUpdatedAt: 1_700_000_000_000,
    })
    const host = mockHost({
      requests: {
        'balance.getStatus': makeStatus(),
        'balance.refresh': input => {
          assert.deepEqual(input, { reset: true })
          return refreshedStatus
        },
      },
    })
    view = await mount(panelModule, { host })

    const input = view.find({ type: 'Input', label: 'Ollama API key' })!
    await view.type(input, `  ${secret}  `)
    await view.press({ type: 'Button', text: 'Save' })

    assert.equal(host.data().secrets.OLLAMA_API_KEY, secret)
    assert.equal(view.valueOf({ type: 'Input', label: 'Ollama API key' }), '')
    assert.ok(view.find({ type: 'Badge', text: 'Ollama · US$ 25,00' }))
    assert.ok(view.find({ type: 'Callout', text: /API key saved to the OS keyring/ }))

    const snapshot = JSON.stringify(view.tree())
    assert.ok(!snapshot.includes(secret))
    assert.equal(view.errors.length, 0)
    assert.equal(view.warnings.length, 0)
    assert.equal(view.refusals.length, 0)
  })

  test('redacts secret if refresh fails after saving', async () => {
    const secret = 'sk-panel-leak-test-321'
    const host = mockHost({
      requests: {
        'balance.getStatus': makeStatus(),
        'balance.refresh': () => {
          throw new Error(`worker rejected ${secret}`)
        },
      },
    })
    view = await mount(panelModule, { host })

    const input = view.find({ type: 'Input', label: 'Ollama API key' })!
    await view.type(input, secret, { submit: true })

    assert.equal(view.valueOf({ type: 'Input', label: 'Ollama API key' }), '')
    const callout = view.find({ type: 'Callout', text: /Failed to save API key:/ })
    assert.ok(callout)
    assert.ok(callout.text.includes('[REDACTED]'))
    assert.ok(!JSON.stringify(view.tree()).includes(secret))
    assert.equal(view.errors.length, 0)
    assert.equal(view.warnings.length, 0)
    assert.equal(view.refusals.length, 0)
  })

  test('clears saved key via secrets.delete and refreshes worker with reset', async () => {
    const host = mockHost({
      secrets: { OLLAMA_API_KEY: 'sk-existing-secret' },
      requests: {
        'balance.getStatus': makeStatus({
          keySource: 'secrets',
          status: 'fresh',
          statusText: 'Ollama · US$ 10,00',
          tone: 'neutral',
        }),
        'balance.refresh': input => {
          assert.deepEqual(input, { reset: true })
          return makeStatus()
        },
      },
    })
    view = await mount(panelModule, { host })

    await view.press({ type: 'Button', text: 'Clear' })

    assert.equal(host.data().secrets.OLLAMA_API_KEY, undefined)
    assert.ok(view.find({ type: 'Badge', text: 'Ollama · sem chave' }))
    assert.ok(view.find({ type: 'Callout', text: /Saved API key removed/ }))
    assert.equal(view.errors.length, 0)
    assert.equal(view.warnings.length, 0)
    assert.equal(view.refusals.length, 0)
  })

  test('shows warning callout and disables Save when secrets.protection is unavailable', async () => {
    const host = mockHost({
      results: { 'secrets.protection': { status: 'unavailable' } },
      requests: { 'balance.getStatus': makeStatus() },
    })
    view = await mount(panelModule, { host })

    const saveButton = view.find({ type: 'Button', text: 'Save' })!
    assert.equal(saveButton.disabled, true)
    assert.ok(view.find({ type: 'Callout', text: /OS keyring unavailable/ }))
    assert.equal(view.errors.length, 0)
    assert.equal(view.warnings.length, 0)
    assert.equal(view.refusals.length, 0)
  })

  test('triggers manual refresh via Refresh button without altering stored secrets', async () => {
    let refreshCalls = 0
    const host = mockHost({
      requests: {
        'balance.getStatus': makeStatus({ keySource: 'env', status: 'stale', statusText: 'Ollama · US$ 5,00 · desatualizado', tone: 'warning' }),
        'balance.refresh': input => {
          refreshCalls++
          assert.equal(input, undefined)
          return makeStatus({ keySource: 'env', status: 'fresh', statusText: 'Ollama · US$ 5,00', tone: 'neutral' })
        },
      },
    })
    view = await mount(panelModule, { host })

    await view.press({ type: 'Button', text: 'Refresh' })

    assert.equal(refreshCalls, 1)
    assert.ok(view.find({ type: 'Badge', text: 'Ollama · US$ 5,00' }))
    assert.equal(view.errors.length, 0)
    assert.equal(view.warnings.length, 0)
    assert.equal(view.refusals.length, 0)
  })

  test('handles capability_denied cleanly without crashing the panel', async () => {
    const host = mockHost({
      capabilities: [],
      requests: {
        'balance.getStatus': makeStatus(),
        'balance.refresh': () => {
          throw hostError('unavailable', 'worker unavailable')
        },
      },
    })
    view = await mount(panelModule, { host })

    const saveButton = view.find({ type: 'Button', text: 'Save' })!
    assert.equal(saveButton.disabled, true)
    assert.ok(view.find({ type: 'Callout', text: /Secrets permission required/ }))
    assert.equal(view.errors.length, 0)
    assert.equal(view.warnings.length, 0)
    assert.equal(view.refusals.length, 1)
    assert.equal(view.refusals[0].method, 'secrets.protection')
    assert.equal(view.refusals[0].code, 'capability_denied')
  })
})
