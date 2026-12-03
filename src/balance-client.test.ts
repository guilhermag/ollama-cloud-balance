import { assert, describe, test } from 'orca/testing'
import {
  assertAllowedBalanceUrl, fetchBalance, getOllamaApiKey, normalizeApiKey, OLLAMA_BALANCE_URL, parseRetryAfter,
  redactSecret,
} from './balance-client.ts'
import type { BalanceFetchResult } from './balance-client.ts'

const secret = 'sk-test-secret-999'
const env = { OLLAMA_API_KEY: secret }

function failure(result: BalanceFetchResult) {
  if (result.ok) assert.fail('Expected a balance error')
  return result.error
}

describe('balance client', () => {
  test('normalizes injected keys and never fetches without one', async () => {
    assert.equal(getOllamaApiKey({ OLLAMA_API_KEY: `  ${secret}  ` }), secret)
    for (const emptyEnv of [{}, { OLLAMA_API_KEY: '' }, { OLLAMA_API_KEY: '   ' }]) {
      assert.equal(getOllamaApiKey(emptyEnv), undefined)
      const result = await fetchBalance({
        env: emptyEnv,
        fetch: async () => assert.fail('Unexpected fetch without key'),
      })
      assert.equal(failure(result).kind, 'missing_key')
    }
  })

  test('sends credentials only to the exact HTTPS balance endpoint', async () => {
    assertAllowedBalanceUrl(OLLAMA_BALANCE_URL)
    for (const url of [
      'http://ollama.com/api/balance', 'https://evil.com/api/balance', 'https://ollama.com/other',
      'https://ollama.com/api/balance?x=1', 'https://ollama.com/api/balance#x',
      'https://user:pass@ollama.com/api/balance', 'https://ollama.com:444/api/balance',
    ]) {
      assert.throws(() => assertAllowedBalanceUrl(url))
    }
    const signal = new AbortController().signal
    let requested = false
    const result = await fetchBalance({
      env: { OLLAMA_API_KEY: ` ${secret} ` },
      signal,
      fetch: async (url, init) => {
        requested = true
        assert.equal(url, OLLAMA_BALANCE_URL)
        assert.equal(init.method, 'GET')
        assert.equal(init.redirect, 'error')
        assert.equal(init.signal, signal)
        assert.deepEqual(init.headers, { Authorization: `Bearer ${secret}`, Accept: 'application/json' })
        return Response.json({
          included: {
            balance_usd: 12.4, allowance_usd: 20, period: { from: '2026-12-01', until: '2027-01-01' },
          },
          purchased: { balance_usd: 25 },
        })
      },
    })
    assert.ok(requested)
    assert.deepEqual(result, {
      ok: true,
      balance: {
        kind: 'monthly', balanceUsd: 12.4, allowanceUsd: 20,
        period: { from: '2026-12-01', until: '2027-01-01' }, purchasedUsd: 25,
      },
    })
  })

  test('preserves zero monthly and legacy balances and reads reset details', async () => {
    const monthly = await fetchBalance({
      env,
      fetch: async () => Response.json({
        included: {
          balance_usd: 0, session: { remaining_percent: 75 }, weekly: { remaining_percent: 40 },
        },
        purchased: { balance_usd: 0 },
      }),
    })
    assert.ok(monthly.ok && monthly.balance.kind === 'monthly')
    assert.equal(monthly.balance.balanceUsd, 0)
    assert.equal(monthly.balance.purchasedUsd, 0)

    const legacy = await fetchBalance({
      env,
      fetch: async () => Response.json({
        included: {
          session: { remaining_percent: 0, resets_at: '2026-12-04T00:00:00Z' },
          weekly: { remaining_percent: 40 },
        },
      }),
    })
    assert.ok(legacy.ok && legacy.balance.kind === 'legacy')
    assert.equal(legacy.balance.session.remainingPercent, 0)
    assert.equal(legacy.balance.session.resetsAt, '2026-12-04T00:00:00Z')
    assert.equal(legacy.balance.weekly.remainingPercent, 40)
  })

  test('distinguishes redirect refusal from network failure via fetch error causes', async () => {
    for (const [cause, kind] of [
      ['unexpected redirect', 'redirect_blocked'],
      ['connect ECONNREFUSED', 'network_error'],
    ]) {
      const result = await fetchBalance({
        env,
        fetch: async () => {
          throw Object.assign(new TypeError('fetch failed'), { cause: new Error(cause) })
        },
      })
      assert.equal(failure(result).kind, kind)
    }
  })

  test('blocks redirected and wrong-origin responses before reading their body', async () => {
    for (const [redirected, url] of [[true, OLLAMA_BALANCE_URL], [false, 'https://evil.com/api/balance']] as const) {
      const result = await fetchBalance({
        env,
        fetch: async () => ({
          status: 200, redirected, url, headers: new Headers(),
          json: async () => assert.fail('Unexpected body read'),
        }),
      })
      assert.equal(failure(result).kind, 'redirect_blocked')
    }
  })

  test('classifies HTTP failures and redacts response details', async () => {
    for (const [status, kind] of [
      [400, 'invalid_request'], [401, 'invalid_key'], [403, 'account_suspended'],
      [404, 'http_error'], [429, 'rate_limited'], [500, 'server_error'], [503, 'service_unavailable'],
    ] as const) {
      const result = await fetchBalance({
        env,
        fetch: async () => Response.json({ error: `bad bEaReR ${secret} and ${secret}` }, { status }),
      })
      const error = failure(result)
      assert.equal(error.kind, kind)
      assert.equal(error.status, status)
      assert.equal(error.message, 'bad [REDACTED] and [REDACTED]')
    }
  })

  test('parses rate-limit seconds and HTTP-dates, clamping elapsed values', async () => {
    const target = 1_700_000_013_000
    const nowMs = target - 12_500
    for (const [header, seconds] of [
      ['45', 45], ['0', 1], [new Date(target).toUTCString(), 13],
      ['Tuesday, 14-Nov-23 22:13:33 GMT', 13], ['Tue Nov 14 22:13:33 2023', 13],
      [new Date(target - 20_000).toUTCString(), 1], [null, undefined],
      ['garbage', undefined], ['-12', undefined], ['1.5', undefined],
    ] as const) {
      assert.equal(parseRetryAfter(header, nowMs), seconds)
      const result = await fetchBalance({
        env, nowMs,
        fetch: async () => new Response('unreadable JSON', {
          status: 429,
          headers: header === null ? undefined : { 'Retry-After': header },
        }),
      })
      const error = failure(result)
      assert.equal(error.kind, 'rate_limited')
      assert.equal(error.retryAfterSeconds, seconds)
    }
  })

  test('rejects malformed JSON, invalid amounts and incomplete legacy limits', async () => {
    const invalidResponses = [
      new Response('{'), Response.json({}), Response.json({ included: { balance_usd: -1 } }),
      Response.json({ included: { balance_usd: 2 }, purchased: { balance_usd: 'unknown' } }),
      Response.json({ included: { session: { remaining_percent: 0 } } }),
    ]
    for (const response of invalidResponses) {
      assert.equal(failure(await fetchBalance({ env, fetch: async () => response })).kind, 'invalid_payload')
    }
    const result = await fetchBalance({
      env,
      fetch: async () => ({
        status: 200, redirected: false, url: OLLAMA_BALANCE_URL, headers: new Headers(),
        json: async () => ({ included: { balance_usd: NaN } }),
      }),
    })
    assert.equal(failure(result).kind, 'invalid_payload')
  })

  test('redacts literal keys in thrown errors and success display fields', async () => {
    const result = await fetchBalance({
      env,
      fetch: async () => { throw new Error(`failed with ${secret}`) },
    })
    assert.equal(failure(result).message, 'failed with [REDACTED]')
    assert.equal(redactSecret('first a.+b then Bearer other', 'a.+b'), 'first [REDACTED] then [REDACTED]')

    const balance = await fetchBalance({
      env,
      fetch: async () => Response.json({
        included: { balance_usd: 1, period: { from: secret, until: 'Bearer other' } },
      }),
    })
    assert.ok(balance.ok && balance.balance.kind === 'monthly')
    assert.deepEqual(balance.balance.period, { from: '[REDACTED]', until: '[REDACTED]' })
  })

  test('prefers explicit apiKey over env, normalizes whitespace, and redacts explicit keys', async () => {
    const overrideKey = 'sk-override-secret-456'
    assert.equal(normalizeApiKey(`  ${overrideKey}  `), overrideKey)
    assert.equal(normalizeApiKey('   '), undefined)
    assert.equal(normalizeApiKey(null), undefined)

    let sentAuth = ''
    const overrideResult = await fetchBalance({
      apiKey: `  ${overrideKey}  `,
      env,
      fetch: async (_url, init) => {
        sentAuth = new Headers(init.headers).get('Authorization') ?? ''
        return Response.json({ included: { balance_usd: 4.5 } })
      },
    })
    assert.ok(overrideResult.ok)
    assert.equal(sentAuth, `Bearer ${overrideKey}`)

    const fallbackResult = await fetchBalance({
      apiKey: '   ',
      env,
      fetch: async (_url, init) => {
        sentAuth = new Headers(init.headers).get('Authorization') ?? ''
        return Response.json({ included: { balance_usd: 5.5 } })
      },
    })
    assert.ok(fallbackResult.ok)
    assert.equal(sentAuth, `Bearer ${secret}`)

    const missingResult = await fetchBalance({
      apiKey: '  ',
      env: {},
      fetch: async () => assert.fail('Unexpected fetch without key'),
    })
    assert.equal(failure(missingResult).kind, 'missing_key')

    const redactedError = await fetchBalance({
      apiKey: overrideKey,
      env: {},
      fetch: async () => { throw new Error(`rejected ${overrideKey}`) },
    })
    assert.equal(failure(redactedError).message, 'rejected [REDACTED]')
  })
})
