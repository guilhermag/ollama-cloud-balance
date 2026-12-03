import { assert, describe, test } from 'orca/testing'
import { fetchBalance } from './balance-client.ts'
import type { ParsedBalance } from './balance-client.ts'
import {
  applyBalanceResult, createInitialBalanceState, formatBalanceText, formatStatusBarUpdate, formatUsd,
} from './balance-formatter.ts'

const monthly: ParsedBalance = {
  kind: 'monthly', balanceUsd: 12.4, allowanceUsd: 20, period: { from: '2026-12-01', until: '2027-01-01' },
}
const legacy: ParsedBalance = {
  kind: 'legacy',
  session: { remainingPercent: 74.7, resetsAt: '2026-12-04T00:00:00Z' },
  weekly: { remainingPercent: 40 },
}

const initial = createInitialBalanceState()
const updatedAt = 1_700_000_000_000
const secret = 'sk-test-secret-999'
const env = { OLLAMA_API_KEY: secret }

describe('balance status bar', () => {
  test('formats the idle state and accepts a custom item ID', () => {
    assert.deepEqual(formatStatusBarUpdate(initial, 'custom'), {
      id: 'custom', text: 'Ollama · ...', icon: 'cloud', tone: 'neutral', tooltip: 'Clique para atualizar.',
    })
  })

  test('formats monthly amounts, zero, and a detailed tooltip', () => {
    assert.equal(formatUsd(1234.5), 'US$ 1.234,50')
    assert.equal(formatUsd(-0), 'US$ 0,00')
    assert.equal(formatBalanceText({ kind: 'monthly', balanceUsd: 0 }), 'Ollama · US$ 0,00')
    const state = applyBalanceResult(initial, { ok: true, balance: monthly }, updatedAt)
    const update = formatStatusBarUpdate(state)
    assert.equal(update.text, 'Ollama · US$ 12,40')
    assert.equal(update.id, 'balance')
    assert.equal(update.tone, 'neutral')
    for (const text of ['US$ 12,40', 'Franquia · US$ 20,00', '2026-12-01', '2027-01-01', 'Última atualização']) {
      assert.ok(update.tooltip.includes(text))
    }
  })

  test('rounds legacy percentages and renders zero and reset details', () => {
    assert.equal(formatBalanceText(legacy), 'Ollama · sessão 75% · semana 40%')
    const balance: ParsedBalance = { ...legacy, weekly: { remainingPercent: 0 } }
    const update = formatStatusBarUpdate(applyBalanceResult(initial, { ok: true, balance }, updatedAt))
    assert.equal(update.text, 'Ollama · sessão 75% · semana 0%')
    assert.ok(update.tooltip.includes('Semana · 0%'))
    assert.ok(update.tooltip.includes('2026-12-04T00:00:00Z'))
  })

  test('shows positive purchased credits for either plan', () => {
    for (const balance of [monthly, legacy]) {
      const text = formatBalanceText(balance)
      const result = { ok: true, balance: { ...balance, purchasedUsd: 25 } } as const
      const update = formatStatusBarUpdate(applyBalanceResult(initial, result, updatedAt))
      assert.equal(update.text, `${text} · extra US$ 25,00`)
      assert.ok(update.tooltip.includes('Créditos extras · US$ 25,00'))
      assert.ok(!text.includes('extra'))
      assert.equal(formatBalanceText({ ...balance, purchasedUsd: 0 }), text)
    }
  })

  test('shows distinct error labels and tones for first-load failures', async () => {
    for (const [status, label, tone] of [
      [401, 'chave inválida', 'danger'], [403, 'conta suspensa', 'danger'],
      [429, 'limite atingido', 'warning'], [503, 'indisponível', 'warning'],
      [500, 'erro', 'danger'],
    ] as const) {
      const result = await fetchBalance({ env, fetch: async () => Response.json({ error: 'Detalhe' }, { status }) })
      const state = applyBalanceResult(initial, result, updatedAt)
      const update = formatStatusBarUpdate(state)
      assert.equal(state.status, 'error')
      assert.equal(update.text, `Ollama · ${label}`)
      assert.equal(update.tone, tone)
      assert.ok(update.tooltip.includes('Detalhe'))
    }
    const missing = await fetchBalance({ env: {}, fetch: async () => assert.fail('Unexpected fetch') })
    const update = formatStatusBarUpdate(applyBalanceResult(initial, missing, updatedAt))
    assert.equal(update.text, 'Ollama · sem chave')
    assert.equal(update.tone, 'warning')
  })

  test('preserves either balance across failures, redacts secrets and recovers', async () => {
    const failures = await Promise.all([
      ...[401, 403, 429, 503].map(status => fetchBalance({
        env,
        fetch: async () => Response.json(
          { error: `Falha Bearer ${secret} e ${secret}` },
          { status, headers: { 'Retry-After': '45' } },
        ),
      })),
      fetchBalance({ env, fetch: async () => { throw new Error(`Falha com ${secret}`) } }),
    ])

    for (const balance of [monthly, legacy]) {
      const success = { ok: true, balance } as const
      let state = applyBalanceResult(initial, success, updatedAt)
      for (const result of failures) {
        assert.ok(!result.ok)
        assert.ok(!result.error.message.includes(secret))
        state = applyBalanceResult(state, result, updatedAt + 1)
        const update = formatStatusBarUpdate(state)
        assert.equal(state.status, 'stale')
        assert.equal(state.lastBalance, balance)
        assert.equal(state.lastUpdatedAt, updatedAt)
        assert.equal(update.text, `${formatBalanceText(balance)} · desatualizado`)
        assert.equal(update.tone, 'warning')
        assert.ok(update.tooltip.includes('desatualizado'))
        assert.ok(update.tooltip.includes(result.error.message))
        if (result.error.kind === 'rate_limited') assert.ok(update.tooltip.includes('45 s'))
        for (const output of [update.text, update.tooltip, JSON.stringify(state)]) {
          assert.ok(!output.includes(secret))
        }
      }
      const recovered = applyBalanceResult(state, success, updatedAt + 2)
      assert.equal(recovered.status, 'fresh')
      assert.equal(recovered.lastUpdatedAt, updatedAt + 2)
      assert.equal(recovered.lastError, null)
      assert.equal(formatStatusBarUpdate(recovered).text, formatBalanceText(balance))
    }
  })
})
