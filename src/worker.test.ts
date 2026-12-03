
import { afterEach, assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { FetchLike } from './balance-client.ts'
import type { StatusBarUpdatePayload } from './balance-formatter.ts'
import { OLLAMA_API_KEY_SECRET } from './protocol.ts'
import * as workerModule from './worker.ts'

const key = 'sk-worker-synthetic-123'
const balanceText = 'Ollama · US$ 12,40'
const command = 'refresh-balance'
const statusUpdate = 'statusBar.update'
const pollDelay = 60_000
const timeoutDelay = 15_000
const now = () => Date.UTC(2026, 11, 3)

const tick = () => new Promise<void>(resolve => globalThis.setTimeout(resolve, 0))

async function waitForCondition(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return
    await tick()
  }
  assert.ok(predicate(), 'Worker did not reach the expected state')
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function balanceResponse(amount = 12.4): Response {
  return Response.json({ included: { balance_usd: amount } })
}

function rateLimited(seconds: string): Response {
  return Response.json({ error: `Bearer ${key} and ${key}` }, {
    status: 429,
    headers: { 'Retry-After': seconds },
  })
}

let mounted: Awaited<ReturnType<typeof mountWorker>> | undefined

async function setup(
  fetch: FetchLike,
  { env = { OLLAMA_API_KEY: key } as Record<string, string | undefined>, clock = now, host = mockHost() } = {},
) {
  const calls: { url: string; init: RequestInit }[] = []
  const timers = new Map<number, { fn: () => void; delay: number }>()
  let handle = 0
  workerModule.configureWorker({
    env,
    now: clock,
    fetch: (url, init) => {
      calls.push({ url, init })
      return fetch(url, init)
    },
    setTimeout(fn, delay) {
      timers.set(++handle, { fn, delay })
      return handle
    },
    clearTimeout(id) {
      timers.delete(id)
    },
  })
  const worker = mounted = await mountWorker(workerModule, { host })
  return {
    worker,
    calls,
    timers,
    delays: () => [...timers.values()].map(timer => timer.delay),
    updates: () => host.callsOf(statusUpdate) as StatusBarUpdatePayload[],
    fire(delay: number) {
      const entry = [...timers].find(([, timer]) => timer.delay === delay)
      assert.ok(entry, `Expected a timer at ${delay} ms`)
      const [id, timer] = entry
      timers.delete(id)
      timer.fn()
    },
  }
}

afterEach(async () => {
  try {
    await mounted?.deactivate()
    if (mounted) assert.equal(mounted.refusals.length, 0)
  } finally {
    mounted = undefined
    workerModule.configureWorker()
  }
})

describe('trusted balance worker', () => {
  test('fetches on startup and polls every 60 seconds', async () => {
    const run = await setup(async () => balanceResponse())
    await waitForCondition(() => run.delays().includes(pollDelay))
    assert.equal(run.calls.length, 1)
    const [{ url, init }] = run.calls
    assert.equal(url, 'https://ollama.com/api/balance')
    assert.equal(init.method, 'GET')
    assert.equal(new Headers(init.headers).get('Authorization'), `Bearer ${key}`)
    const [{ id, text, tone }] = run.updates()
    assert.deepEqual({ id, text, tone }, { id: 'balance', text: balanceText, tone: 'neutral' })
    assert.deepEqual(run.delays(), [pollDelay])

    run.fire(pollDelay)
    await waitForCondition(() => run.delays().includes(pollDelay))
    assert.equal(run.calls.length, 2)
    assert.equal(run.updates().length, 2)
    assert.deepEqual(run.delays(), [pollDelay])
  })

  test('honors Retry-After with a polling floor and timer overflow clamp', async () => {
    const responses = [rateLimited('120'), rateLimited('10'), rateLimited('99999999'), balanceResponse()]
    const run = await setup(async () => responses.shift()!)
    const expectedDelays = [120_000, pollDelay, 2_147_483_647, pollDelay]

    for (const [index, delay] of expectedDelays.entries()) {
      await waitForCondition(() => run.delays().includes(delay))
      assert.deepEqual(run.delays(), [delay])
      assert.equal(run.updates()[index].tone, index === 3 ? 'neutral' : 'warning')
      if (index < 3) run.fire(delay)
    }

    assert.equal(run.calls.length, 4)
  })

  test('retains a stale balance after a 503 and recovers on manual refresh', async () => {
    const responses = [balanceResponse(), new Response(null, { status: 503 }), balanceResponse(25)]
    const run = await setup(async () => responses.shift()!)
    await waitForCondition(() => run.delays().includes(pollDelay))
    run.fire(pollDelay)
    await waitForCondition(() => run.delays().includes(pollDelay))
    const stale = run.updates()[1]
    assert.equal(stale.text, `${balanceText} · desatualizado`)
    assert.equal(stale.tone, 'warning')

    const [oldTimer] = run.timers.keys()
    assert.equal(await run.worker.command(command), 'Ollama · US$ 25,00')
    assert.ok(!run.timers.has(oldTimer))
    assert.deepEqual(run.delays(), [pollDelay])
    assert.equal(run.calls.length, 3)
    assert.equal(run.updates()[2].tone, 'neutral')
  })

  test('coalesces manual refreshes across both fetch and status bar update', async () => {
    const pendingFetch = deferred<Response>()
    const pendingUpdate = deferred<{ ok: true }>()
    const host = mockHost({ results: { [statusUpdate]: () => pendingUpdate.promise } })
    const run = await setup(() => pendingFetch.promise, { host })
    const commands: Promise<unknown>[] = []
    try {
      await waitForCondition(() => run.calls.length === 1)
      commands.push(run.worker.command(command), run.worker.command(command))
      await tick()
      assert.equal(run.calls.length, 1)
      assert.deepEqual(run.delays(), [timeoutDelay])

      pendingFetch.resolve(balanceResponse())
      await waitForCondition(() => run.updates().length === 1)
      commands.push(run.worker.command(command))
      await tick()
      assert.equal(run.calls.length, 1)
      assert.deepEqual(run.delays(), [])
    } finally {
      pendingFetch.resolve(balanceResponse())
      pendingUpdate.resolve({ ok: true })
    }
    assert.deepEqual(await Promise.all(commands), [balanceText, balanceText, balanceText])
    assert.equal(run.updates().length, 1)
    assert.deepEqual(run.delays(), [pollDelay])
  })

  test('aborts timed-out requests and keeps polling', async () => {
    const run = await setup((_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
    }))
    await waitForCondition(() => run.calls.length === 1)
    run.fire(timeoutDelay)
    await waitForCondition(() => run.delays().includes(pollDelay))
    assert.equal(run.calls[0].init.signal?.aborted, true)
    assert.deepEqual(run.delays(), [pollDelay])
    assert.equal(run.updates()[0].tone, 'danger')
  })

  test('deactivation aborts a pending fetch and suppresses late updates', async () => {
    const rejected = deferred<void>()
    const run = await setup((_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => {
        reject(init.signal!.reason)
        rejected.resolve()
      }, { once: true })
    }))
    await waitForCondition(() => run.calls.length === 1)
    assert.deepEqual(run.delays(), [timeoutDelay])
    await run.worker.deactivate()
    assert.equal(run.calls[0].init.signal?.aborted, true)
    await rejected.promise
    await tick()
    assert.deepEqual(run.delays(), [])
    assert.deepEqual(run.updates(), [])
    assert.equal(run.calls.length, 1)
    assert.equal(run.worker.logs.length, 0)
  })

  test('deactivation during a pending status update prevents rescheduling', async () => {
    const pendingUpdate = deferred<{ ok: true }>()
    const host = mockHost({ results: { [statusUpdate]: () => pendingUpdate.promise } })
    const run = await setup(async () => balanceResponse(), { host })
    try {
      await waitForCondition(() => run.updates().length === 1)
      await tick()
      assert.deepEqual(run.delays(), [])
      // The test harness drains pending host calls before invoking its teardown hook.
      workerModule.deactivate()
    } finally {
      pendingUpdate.resolve({ ok: true })
    }
    await tick()
    assert.deepEqual(run.delays(), [])
    assert.equal(run.calls.length, 1)
    assert.equal(run.updates().length, 1)
  })

  test('ignores ambient credentials when given an empty environment', async () => {
    const run = await setup(async () => balanceResponse(), { env: {} })
    assert.equal(await run.worker.command(command), 'Ollama · sem chave')
    assert.equal(run.updates()[0].text, 'Ollama · sem chave')
    assert.equal(run.calls.length, 0)
  })

  test('redacts fetch and host errors across logs, updates and command results', async () => {
    const detail = `secret detail Bearer ${key} and ${key}`
    const responses = [Response.json({ error: detail }, { status: 401 }), rateLimited('120')]
    const host = mockHost({ results: { [statusUpdate]: () => { throw new Error(detail) } } })
    const run = await setup(async () => {
      const response = responses.shift()
      if (!response) throw new Error(detail)
      return response
    }, { host })
    await waitForCondition(() => run.delays().includes(pollDelay))
    const results = [await run.worker.command(command), await run.worker.command(command)]
    assert.equal(run.calls.length, 3)
    assert.equal(run.updates().length, 3)
    assert.ok(run.worker.logs.some(log => log.includes('[REDACTED]')))
    for (const value of [...run.worker.logs, ...run.updates(), ...results]) {
      assert.ok(!JSON.stringify(value).includes(key))
    }
    assert.deepEqual(run.delays(), [pollDelay])
  })

  test('recovers polling and manual refresh after a synchronous dependency error', async () => {
    let throwOnPoll = false
    const run = await setup(async () => balanceResponse(), {
      clock() {
        if (throwOnPoll) {
          throwOnPoll = false
          throw new Error(`boom Bearer ${key}`)
        }
        return now()
      },
    })
    await waitForCondition(() => run.delays().includes(pollDelay))
    throwOnPoll = true
    run.fire(pollDelay)
    await waitForCondition(() => run.delays().includes(pollDelay))
    assert.deepEqual(run.delays(), [pollDelay])
    assert.equal(run.calls.length, 1)
    assert.ok(run.worker.logs.some(log => log.includes('boom [REDACTED]')))
    assert.ok(run.worker.logs.every(log => !log.includes(key)))

    run.fire(pollDelay)
    await waitForCondition(() => run.delays().includes(pollDelay))
    assert.equal(run.calls.length, 2)
    assert.equal(await run.worker.command(command), balanceText)
    assert.equal(run.calls.length, 3)
    assert.deepEqual(run.delays(), [pollDelay])
  })

  test('prefers secrets:own over env and falls back to env when ungranted or empty', async () => {
    const secretKey = 'sk-keyring-secret-777'
    const runWithSecret = await setup(async () => balanceResponse(18), {
      env: { OLLAMA_API_KEY: key },
      host: mockHost({ secrets: { [OLLAMA_API_KEY_SECRET]: `  ${secretKey}  ` } }),
    })
    await waitForCondition(() => runWithSecret.delays().includes(pollDelay))
    assert.equal(new Headers(runWithSecret.calls[0].init.headers).get('Authorization'), `Bearer ${secretKey}`)
    const status = await runWithSecret.worker.request('balance.getStatus')
    assert.deepEqual(status, {
      keySource: 'secrets',
      status: 'fresh',
      statusText: 'Ollama · US$ 18,00',
      tone: 'neutral',
      detail: runWithSecret.updates()[0].tooltip,
      lastUpdatedAt: now(),
    })
    assert.equal(runWithSecret.worker.posts.length, 1)
    assert.equal(runWithSecret.worker.posts[0].event, 'balance.updated')
    assert.deepEqual(runWithSecret.worker.posts[0].payload, status)
    await runWithSecret.worker.deactivate()

    const runWithoutCap = await setup(async () => balanceResponse(19), {
      env: { OLLAMA_API_KEY: key },
      host: mockHost({ capabilities: [], secrets: { [OLLAMA_API_KEY_SECRET]: secretKey } }),
    })
    await waitForCondition(() => runWithoutCap.delays().includes(pollDelay))
    assert.equal(new Headers(runWithoutCap.calls[0].init.headers).get('Authorization'), `Bearer ${key}`)
    assert.equal((await runWithoutCap.worker.request('balance.getStatus')).keySource, 'env')
    assert.equal(runWithoutCap.worker.refusals.length, 0)
  })

  test('redacts secrets:own keys on fetch errors and falls back when secrets.get rejects', async () => {
    const secretKey = 'sk-keyring-error-888'
    const hostWithSecret = mockHost({ secrets: { [OLLAMA_API_KEY_SECRET]: secretKey } })
    const run = await setup(async () => {
      throw new Error(`network fail Bearer ${secretKey} and ${secretKey}`)
    }, { env: {}, host: hostWithSecret })
    await waitForCondition(() => run.delays().includes(pollDelay))
    assert.ok(run.worker.logs.some(log => log.includes('[REDACTED]')))
    for (const value of [...run.worker.logs, ...run.updates(), ...run.worker.posts]) {
      assert.ok(!JSON.stringify(value).includes(secretKey))
    }
    await run.worker.deactivate()

    const failingSecretsHost = mockHost({
      results: { 'secrets.get': () => { throw new Error(`keyring locked for ${secretKey}`) } },
    })
    const fallbackRun = await setup(async () => balanceResponse(33), {
      env: { OLLAMA_API_KEY: key },
      host: failingSecretsHost,
    })
    await waitForCondition(() => fallbackRun.delays().includes(pollDelay))
    assert.ok(fallbackRun.worker.logs.some(log => log.includes('keyring locked')))
    assert.equal(new Headers(fallbackRun.calls[0].init.headers).get('Authorization'), `Bearer ${key}`)
    assert.equal((await fallbackRun.worker.request('balance.getStatus')).keySource, 'env')
  })

  test('balance.refresh with reset aborts in-flight old-key fetch and clears stale state', async () => {
    const oldKey = 'sk-old-account-111'
    const newKey = 'sk-new-account-222'
    const pendingSecondFetch = deferred<Response>()
    let callIndex = 0
    const host = mockHost({ secrets: { [OLLAMA_API_KEY_SECRET]: oldKey } })

    const run = await setup(async (_url, init) => {
      callIndex++
      if (callIndex === 1) return balanceResponse(10)
      if (callIndex === 2) {
        return await new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
          pendingSecondFetch.promise.then(() => undefined, () => undefined)
        })
      }
      return balanceResponse(42)
    }, { env: {}, host })

    await waitForCondition(() => run.delays().includes(pollDelay))
    assert.equal(run.updates()[0].text, 'Ollama · US$ 10,00')

    // Start a background poll with the old key that hangs in-flight.
    run.fire(pollDelay)
    await waitForCondition(() => run.calls.length === 2)
    assert.equal(new Headers(run.calls[1].init.headers).get('Authorization'), `Bearer ${oldKey}`)

    // Rotate the secret and trigger balance.refresh({ reset: true }).
    host.respond('secrets.get', { value: newKey })
    const refreshed = await run.worker.request('balance.refresh', { reset: true })
    assert.equal(run.calls[1].init.signal?.aborted, true)
    assert.equal(run.calls.length, 3)
    assert.equal(new Headers(run.calls[2].init.headers).get('Authorization'), `Bearer ${newKey}`)
    assert.equal(refreshed.status, 'fresh')
    assert.equal(refreshed.statusText, 'Ollama · US$ 42,00')
    assert.equal(refreshed.keySource, 'secrets')

    // Clear the secret and verify reset prevents old balance from showing as stale.
    host.respond('secrets.get', { value: null })
    const cleared = await run.worker.request('balance.refresh', { reset: true })
    assert.equal(cleared.keySource, 'none')
    assert.equal(cleared.status, 'error')
    assert.equal(cleared.statusText, 'Ollama · sem chave')
    assert.equal(run.calls.length, 3)
  })
})
