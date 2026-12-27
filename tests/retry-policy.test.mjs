import assert from 'node:assert/strict'
import test from 'node:test'

import { apply as applyRetry } from '@deepseek-ai/dsh-llm-retry'

import { apply, PROVIDER } from '../src/index.js'

const RETRYABLE_CODES = Object.freeze([
  'EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'AUTH',
])

// Capture the actual adapter policy, not a separately normalized test fixture.
// Do not run plugin effects: those own profile edits and account RPC handlers.
function pluginPolicy(t) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('retry tests must not use the network'))
  let registered
  apply({
    credentials: new Proxy({}, {
      get() { assert.fail('retry policy registration must not access credentials') },
    }),
    llm: {
      registerAdapter(providers, adapter) {
        assert.deepEqual(providers, [PROVIDER])
        assert.equal(registered, undefined)
        registered = adapter
      },
    },
    settings: { register: () => ({}) },
    web: { registerSearchProvider() {} },
    loader: { entries() { assert.fail('retry tests must not inspect profiles') } },
    effect() {},
    inject() {},
  })
  assert.ok(registered)
  return registered.providerRetryPolicy(PROVIDER)
}

// DSH 0.3 moved the Session class out of @deepseek-ai/dsh-session and
// constructs it from writable Session data; earlier hosts keep the legacy
// Session.create factory.
async function createDetachedSession(id) {
  const legacy = await import('@deepseek-ai/dsh-session')
  if (typeof legacy.Session?.create === 'function') return legacy.Session.create(id)
  const [{ checkSessionLog }, { ArraySessionData }, { Session }] = await Promise.all([
    import('@deepseek-ai/dsh-session'),
    import('@deepseek-ai/dsh-session-data'),
    import('@deepseek-ai/dsh-session-store'),
  ])
  const log = checkSessionLog(id, undefined, undefined, undefined, 'snapshot')
  return Session.fromData(new ArraySessionData(log, undefined), { mode: 'create' })
}

async function retryHarness(t, policy) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const session = await createDetachedSession('offline-kimi-retry-test')
  const controller = new AbortController()
  const projections = new Map()
  // Replay the executor's own reducer over real, validated Session events.
  // No retry-count, policy-key, or delay algorithm is duplicated here.
  const stateOf = (currentSession, key) => {
    const projection = projections.get(key)
    assert.ok(projection)
    return currentSession.snapshotEvents().reduce(
      (state, event) => projection.apply(state, event),
      projection.init(),
    )
  }
  let listener
  let dispose
  // In 0.4 the retry executor receives the result of every attempt, with
  // the provider on the call config and the failure on the finish reason.
  const usesFinishEvent = process.env.DSH_KIMI_TEST_HOST === 'dsh-0.4.0'
  await applyRetry({
    // DSH 0.2.2 reads state through the handle register returns and checks
    // that its own fiber is live; DSH 0.2.1 asks sessionProjections by key.
    fiber: { uid: 1 },
    sessionProjections: {
      register(projection) {
        projections.set(projection.key, projection)
        return { stateOf: currentSession => stateOf(currentSession, projection.key) }
      },
      stateOf,
    },
    on(event, callback) {
      assert.equal(event, usesFinishEvent ? 'agent/request-finish' : 'agent/request-error')
      listener = callback
      return () => {}
    },
    effect(register) { dispose = register() },
    logger: { warn() { assert.fail('normal retries must not swallow recovery errors') } },
  }, {}, { random: () => 0.5 })
  t.after(async () => { await dispose() })
  return {
    session,
    controller,
    events: () => session.snapshotEvents(),
    // DSH 0.2.2 appends the retry event after awaiting its projection, a few
    // microtasks after recovery starts; 0.2.1 appends it at once. The mocked
    // clock leaves setImmediate alone, so this lets either one get there.
    settle: () => new Promise(resolve => setImmediate(resolve)),
    recover(failure, next = () => assert.fail('eligible failure must be retried')) {
      const pending = listener({
        agent: { session },
        turn: 1,
        step: 1,
        ...usesFinishEvent
          ? { config: { provider: PROVIDER, model: 'k3.2-flash' }, reason: { kind: 'error', failure } }
          : { provider: PROVIDER, failure },
        retryPolicy: policy,
        signal: controller.signal,
      }, next)
      // Keep assertion failures from leaking an unhandled rejection while the
      // after hook aborts/drains an in-flight wait. Callers still await pending.
      pending.catch(() => {})
      return pending
    },
  }
}

async function expectRetry(t, harness, failure, retry, delayMs, next) {
  const pending = harness.recover(failure, next)
  await harness.settle()
  const scheduled = harness.events().filter(event => event.type === 'llm/retry')
  if (scheduled.length !== retry) {
    // Surface the real append failure (the issue's NaN regression), rather
    // than only reporting that the expected event was absent.
    await pending
    assert.fail(`expected retry ${retry} to be durable before its wait`)
  }
  const event = scheduled.at(-1)
  assert.equal(event.data.retry, retry)
  assert.equal(event.data.maxRetries, 5)
  assert.equal(event.data.provider, PROVIDER)
  assert.equal(event.data.mode, 'normal')
  assert.equal(event.data.delayMs, delayMs)
  assert.ok(Number.isFinite(event.data.delayMs))
  assert.deepEqual(event.data.failure, failure)
  assert.ok(Object.isFrozen(event.data))
  assert.equal(harness.events().filter(item => item.type === 'llm/retry-started').length, retry - 1)

  t.mock.timers.tick(delayMs - 1)
  await Promise.resolve()
  assert.equal(harness.events().filter(item => item.type === 'llm/retry-started').length, retry - 1)
  t.mock.timers.tick(1)
  assert.deepEqual(await pending, { kind: 'retry' })
  const started = harness.events().at(-1)
  assert.equal(started.type, 'llm/retry-started')
  assert.equal(started.data.retry, retry)
  assert.equal(started.data.retryId, event.data.retryId)
}

test('registered adapter exposes a complete immutable retry policy', t => {
  const policy = pluginPolicy(t)
  assert.deepEqual(policy, {
    mode: 'normal',
    maxRetries: 5,
    retryableCodes: [...RETRYABLE_CODES],
    initialDelayMs: 500,
    maxDelayMs: 10000,
    jitterRatio: 0.1,
  })
  assert.ok(Object.isFrozen(policy))
  assert.ok(Object.isFrozen(policy.retryableCodes))
  assert.throws(() => { policy.initialDelayMs = 0 }, TypeError)
  assert.throws(() => { policy.retryableCodes.push('QUOTA') }, TypeError)
})

for (const code of RETRYABLE_CODES) {
  test(`${code}: actual policy retries five times with finite default delays, then preserves the failure`, async t => {
    const harness = await retryHarness(t, pluginPolicy(t))
    // No providerRetryAfterMs: that would bypass the broken local-backoff path.
    const failure = { code, message: `Synthetic ${code} provider failure` }
    const originalError = new Error(failure.message)
    let downstreamCalls = 0
    const next = () => {
      downstreamCalls++
      throw originalError
    }
    // The host's default backoff doubles from 0.5 s to 8 s, 15.5 s in all.
    const delays = [500, 1000, 2000, 4000, 8000]
    for (const [index, delayMs] of delays.entries()) {
      await expectRetry(t, harness, failure, index + 1, delayMs, next)
    }
    assert.equal(downstreamCalls, 0)
    const before = harness.events()
    await assert.rejects(harness.recover(failure, next), error => error === originalError)
    assert.equal(downstreamCalls, 1)
    assert.deepEqual(harness.events(), before)
    assert.deepEqual(before.map(event => event.type), delays.flatMap(() => ['llm/retry', 'llm/retry-started']))
    assert.ok(before.every(event => event.data.retryId === before[0].data.retryId))
  })
}

test('nonretryable QUOTA goes straight downstream without a retry event', async t => {
  const harness = await retryHarness(t, pluginPolicy(t))
  const failure = { code: 'QUOTA', message: 'Synthetic exhausted weekly quota' }
  const originalError = new Error(failure.message)
  let downstreamCalls = 0
  await assert.rejects(harness.recover(failure, () => {
    downstreamCalls++
    throw originalError
  }), error => error === originalError)
  assert.equal(downstreamCalls, 1)
  assert.deepEqual(harness.events(), [])
})

test('finite providerRetryAfterMs is honored instead of local backoff', async t => {
  const harness = await retryHarness(t, pluginPolicy(t))
  const failure = { code: 'RATE_LIMIT', message: 'Synthetic rate limit', providerRetryAfterMs: 750 }
  await expectRetry(t, harness, failure, 1, 750)
})

test('providerRetryAfterMs above the policy cap is not retried', async t => {
  const harness = await retryHarness(t, pluginPolicy(t))
  const failure = { code: 'RATE_LIMIT', message: 'Synthetic long rate limit', providerRetryAfterMs: 10001 }
  const originalError = new Error(failure.message)
  let downstreamCalls = 0
  const pending = harness.recover(failure, () => {
    downstreamCalls++
    throw originalError
  })
  assert.deepEqual(harness.events(), [])
  await assert.rejects(pending, error => error === originalError)
  assert.equal(downstreamCalls, 1)
})

test('cancellation during backoff never starts the scheduled retry', async t => {
  const harness = await retryHarness(t, pluginPolicy(t))
  const pending = harness.recover({ code: 'TIMEOUT', message: 'Synthetic timeout' })
  await harness.settle()
  if (harness.events().length === 0) await pending
  assert.deepEqual(harness.events().map(event => event.type), ['llm/retry'])
  t.mock.timers.tick(100)
  harness.controller.abort(new Error('Synthetic user cancellation'))
  assert.equal(await pending, undefined)
  t.mock.timers.tick(10000)
  await Promise.resolve()
  assert.deepEqual(harness.events().map(event => event.type), ['llm/retry'])
})

test('a synthetic request can succeed after the first scheduled retry', async t => {
  const harness = await retryHarness(t, pluginPolicy(t))
  const originalError = new Error('Synthetic timeout before success')
  let attempts = 0
  async function run() {
    attempts++
    if (attempts === 2) return 'offline success'
    const decision = await harness.recover({ code: 'TIMEOUT', message: originalError.message }, () => {
      throw originalError
    })
    assert.deepEqual(decision, { kind: 'retry' })
    return run()
  }
  const result = run()
  result.catch(() => {})
  await harness.settle()
  if (harness.events().length === 0) await result
  assert.equal(attempts, 1)
  assert.equal(harness.events()[0].data.delayMs, 500)
  t.mock.timers.tick(500)
  assert.equal(await result, 'offline success')
  assert.equal(attempts, 2)
  assert.deepEqual(harness.events().map(event => event.type), ['llm/retry', 'llm/retry-started'])
})

test('negative control: unresolved policy reproduces the real Session serialization failure', async t => {
  const harness = await retryHarness(t, {
    mode: 'normal',
    maxRetries: 2,
    retryableCodes: [...RETRYABLE_CODES],
  })
  // Unlike JSON.stringify (which silently writes NaN as null), real Session
  // append must reject the non-finite delay produced by this legacy policy.
  await assert.rejects(
    harness.recover({ code: 'TIMEOUT', message: 'Synthetic timeout' }),
    /session event "llm\/retry" carries non-JSON-serializable data/u,
  )
  assert.deepEqual(harness.events(), [])
})
