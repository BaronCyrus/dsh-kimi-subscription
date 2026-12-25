import assert from 'node:assert/strict'
import test from 'node:test'

import { createKimiUsageReader, KIMI_USAGE_URL, parseKimiUsage } from '../src/usage.js'

const payload = {
  usage: { used: '400', limit: '1000', resetTime: '2026-08-03T05:20:51Z' },
  limits: [
    {
      name: 'Rate limit',
      window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
      detail: { used: '25', limit: '100', resetTime: '2026-07-27T10:00:00Z' },
    },
  ],
  boosterWallet: {
    balance: { type: 'BOOSTER', amount: '100000000', amountLeft: '45000000' },
    monthlyChargeLimitEnabled: true,
    monthlyChargeLimit: { priceInCents: '2000', currency: 'CNY' },
    monthlyUsed: { priceInCents: '600', currency: 'CNY' },
  },
}

test('official usages payload is normalized with remaining quota and reset windows', () => {
  const parsed = parseKimiUsage(payload)
  assert.deepEqual(parsed.summary, {
    window: { duration: 1, unit: 'week' },
    used: 400,
    limit: 1000,
    remaining: 600,
    remainingPercent: 60,
    resetAt: '2026-08-03T05:20:51Z',
  })
  assert.deepEqual(parsed.limits, [{
    name: 'Rate limit',
    window: { duration: 5, unit: 'hour' },
    used: 25,
    limit: 100,
    remaining: 75,
    remainingPercent: 75,
    resetAt: '2026-07-27T10:00:00Z',
  }])
  assert.deepEqual(parsed.extraUsage, {
    balanceCents: 45,
    totalCents: 100,
    monthlyChargeLimitEnabled: true,
    monthlyChargeLimitCents: 2000,
    monthlyUsedCents: 600,
    currency: 'CNY',
  })
})

test('usage reader sends host-only bearer auth and caches the official endpoint', async () => {
  let requests = 0
  let observed
  let clock = 1000
  const reader = createKimiUsageReader({
    getAuth: async () => ({ auth: { apiKey: 'subscription-secret' } }),
    now: () => clock,
    fetchImpl: async (url, init) => {
      requests += 1
      observed = { url, authorization: init.headers.Authorization }
      return { ok: true, status: 200, async json() { return payload } }
    },
  })
  const first = await reader.read()
  const second = await reader.read()
  assert.equal(requests, 1)
  assert.deepEqual(observed, { url: KIMI_USAGE_URL, authorization: 'Bearer subscription-secret' })
  assert.deepEqual(second, first)
  assert.equal(first.fetchedAt, 1000)
  clock += 61_000
  await reader.read()
  assert.equal(requests, 2)
})

test('usage is read from the region the credential belongs to', async () => {
  const urls = []
  const readerFor = baseUrl => createKimiUsageReader({
    getAuth: async () => ({ auth: { apiKey: 'subscription-secret', baseUrl } }),
    fetchImpl: async url => {
      urls.push(url)
      return { ok: true, status: 200, async json() { return payload } }
    },
  })
  await readerFor('https://api.kimi.ai/coding').read()
  await readerFor('https://api.kimi.com/coding').read()
  assert.deepEqual(urls, ['https://api.kimi.ai/coding/v1/usages', KIMI_USAGE_URL])
  assert.equal(KIMI_USAGE_URL, 'https://api.kimi.com/coding/v1/usages')

  // A base URL outside the two regions never receives the credential.
  await assert.rejects(
    () => readerFor('https://usage.example/coding').read(),
    error => error.message === 'Kimi Code subscription region is not recognized',
  )
  assert.equal(urls.length, 2)
})

test('OAuth Authorization headers are accepted and auth failures are sanitized', async () => {
  let authorization
  const oauthReader = createKimiUsageReader({
    getAuth: async () => ({ auth: { headers: { authorization: 'Bearer oauth-secret' } } }),
    fetchImpl: async (_url, init) => {
      authorization = init.headers.Authorization
      return { ok: true, status: 200, async json() { return {} } }
    },
  })
  await oauthReader.read()
  assert.equal(authorization, 'Bearer oauth-secret')

  const failed = createKimiUsageReader({
    getAuth: async () => ({ auth: { apiKey: 'secret-never-echo' } }),
    fetchImpl: async () => ({ ok: false, status: 401 }),
  })
  await assert.rejects(
    () => failed.read(),
    error => error.message === 'Kimi Code subscription sign-in needs to be renewed'
      && !error.message.includes('secret-never-echo'),
  )
})

test('cancelled callers do not abort or evict a shared usage request', async () => {
  let requests = 0
  let sharedSignal
  let markStarted
  let releaseRequest
  const started = new Promise(resolve => { markStarted = resolve })
  const released = new Promise(resolve => { releaseRequest = resolve })
  const reader = createKimiUsageReader({
    getAuth: async () => ({ auth: { apiKey: 'subscription-secret' } }),
    fetchImpl: async (_url, init) => {
      requests += 1
      sharedSignal = init.signal
      markStarted()
      await released
      init.signal.throwIfAborted()
      return { ok: true, status: 200, async json() { return payload } }
    },
  })
  const firstController = new AbortController()
  const secondController = new AbortController()
  const firstReason = new DOMException('first caller left the page', 'AbortError')
  const secondReason = new DOMException('second caller left the page', 'AbortError')
  const first = assert.rejects(
    reader.read({ signal: firstController.signal }),
    error => error === firstReason,
  )
  await started
  const second = assert.rejects(
    reader.read({ signal: secondController.signal }),
    error => error === secondReason,
  )
  firstController.abort(firstReason)
  await first
  assert.equal(sharedSignal.aborted, false)
  const lateSubscriber = reader.read()
  secondController.abort(secondReason)
  await second
  assert.equal(sharedSignal.aborted, false)
  assert.equal(requests, 1, 'late subscribers keep joining the live shared request')
  releaseRequest()
  const result = await lateSubscriber
  assert.equal(result.summary.remainingPercent, 60)
  await reader.read()
  assert.equal(requests, 1, 'the surviving shared request still populates the cache')
})

test('shared usage timeouts clear the flight for the next read', async () => {
  let requests = 0
  const reader = createKimiUsageReader({
    getAuth: async () => ({ auth: { apiKey: 'subscription-secret' } }),
    timeoutMs: 5,
    fetchImpl: async (_url, init) => {
      requests += 1
      return new Promise((resolve, reject) => {
        const fallback = setTimeout(() => reject(new Error('test fetch did not abort')), 1_000)
        init.signal.addEventListener('abort', () => {
          clearTimeout(fallback)
          reject(init.signal.reason)
        }, { once: true })
      })
    },
  })
  const first = reader.read()
  const second = reader.read()
  await assert.rejects(first, error => error?.name === 'TimeoutError')
  await assert.rejects(second, error => error?.name === 'TimeoutError')
  assert.equal(requests, 1)
  await assert.rejects(reader.read(), error => error?.name === 'TimeoutError')
  assert.equal(requests, 2)
})

test('a forced usage refresh remains privately cancellable', async () => {
  let sharedSignal
  let forcedSignal
  let sharedStarted
  let forcedStarted
  let releaseShared
  const sharedReady = new Promise(resolve => { sharedStarted = resolve })
  const forcedReady = new Promise(resolve => { forcedStarted = resolve })
  const sharedReleased = new Promise(resolve => { releaseShared = resolve })
  let requests = 0
  const reader = createKimiUsageReader({
    getAuth: async () => ({ auth: { apiKey: 'subscription-secret' } }),
    fetchImpl: async (_url, init) => {
      requests += 1
      if (requests === 1) {
        sharedSignal = init.signal
        sharedStarted()
        await sharedReleased
      } else {
        forcedSignal = init.signal
        forcedStarted()
        await new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        })
      }
      init.signal.throwIfAborted()
      return { ok: true, status: 200, async json() { return payload } }
    },
  })
  const shared = reader.read()
  await sharedReady
  const controller = new AbortController()
  const reason = new DOMException('forced refresh cancelled', 'AbortError')
  const forced = assert.rejects(
    reader.read({ force: true, signal: controller.signal }),
    error => error === reason,
  )
  await forcedReady
  controller.abort(reason)
  await forced
  assert.equal(forcedSignal.aborted, true)
  assert.equal(sharedSignal.aborted, false)
  releaseShared()
  assert.equal((await shared).summary.remainingPercent, 60)
})

test('the default fetch is resolved per call across a sibling scoped-wrapper teardown', async () => {
  const original = globalThis.fetch
  // Mimic a sibling plugin's scoped proxy wrapper installed while this plugin
  // loads: it forwards through a mutable fallback that is nulled on teardown.
  let baseFetch = original
  globalThis.fetch = (...args) => baseFetch(...args)
  const reader = createKimiUsageReader({
    getAuth: async () => ({ auth: { apiKey: 'subscription-secret' } }),
  })
  try {
    // Scope ends: the ambient binding is restored and the wrapper dismantled.
    globalThis.fetch = async () => ({ ok: true, status: 200, async json() { return payload } })
    baseFetch = undefined
    const usage = await reader.read()
    assert.equal(usage.summary.remainingPercent, 60)
  } finally {
    globalThis.fetch = original
  }
})

// Observed shape on plans whose `limits` carries only the 5-hour window while
// monthly totals live in the ratio-based `usages` map.
const ratioPayload = {
  limits: [
    {
      window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
      detail: { limit: '100', used: '1', remaining: '99', resetTime: '2026-12-24T18:45:45Z' },
    },
  ],
  usages: {
    limit_5h: { used_ratio: 0.0121, reset_time: '2026-12-24T18:45:44Z' },
    limit_month_total: { used_ratio: 0.0287, reset_time: '2027-01-25T00:00:00Z' },
    limit_month_code: { used_ratio: 0.0211, reset_time: '2027-01-25T00:00:00Z' },
  },
}

test('usages monthly quotas are appended beside existing windows without duplicating 5h', () => {
  const parsed = parseKimiUsage(ratioPayload)
  assert.equal(parsed.summary, null)
  assert.equal(parsed.limits.length, 2)
  assert.deepEqual(parsed.limits[0], {
    window: { duration: 5, unit: 'hour' },
    used: 1,
    limit: 100,
    remaining: 99,
    remainingPercent: 99,
    resetAt: '2026-12-24T18:45:45Z',
  })
  assert.deepEqual(parsed.limits[1], {
    window: { duration: 1, unit: 'month' },
    used: 2.87,
    limit: 100,
    remaining: 97.13,
    remainingPercent: 97.13,
    usedPercent: 2.87,
    codeUsedPercent: 2.11,
    kimiUsedPercent: 0.76,
    resetAt: '2027-01-25T00:00:00Z',
  })
})

test('usages supplies 5h, 7d, and monthly rows when legacy windows are absent, and fills gaps only', () => {
  const fromUsagesOnly = parseKimiUsage({
    usages: {
      limit_5h: { used_ratio: 0.5, reset_time: '2026-12-24T20:00:00Z' },
      limit_7d: { used_ratio: 0.25 },
      limit_month_total: { used_ratio: 0.1 },
    },
  })
  assert.deepEqual(fromUsagesOnly.limits.map(row => row.window), [
    { duration: 5, unit: 'hour' },
    { duration: 7, unit: 'day' },
    { duration: 1, unit: 'month' },
  ])
  assert.equal(fromUsagesOnly.limits[2].codeUsedPercent, undefined)

  const mixed = parseKimiUsage({
    usage: { limit: 1000, used: 200 },
    limits: [{ window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' }, detail: { limit: 100, used: 10 } }],
    usages: {
      limit_5h: { used_ratio: 0.5 },
      limit_7d: { used_ratio: 0.4 },
      limit_month_total: { used_ratio: 0.25 },
    },
  })
  // summary (1 week) covers 7d, limits already has 5h, only month is added.
  assert.equal(mixed.summary.remainingPercent, 80)
  assert.equal(mixed.limits.length, 2)
  assert.deepEqual(mixed.limits.map(row => row.window), [
    { duration: 5, unit: 'hour' },
    { duration: 1, unit: 'month' },
  ])

  const fromWindowedMonth = parseKimiUsage({
    limits: [{ window: { duration: 1, timeUnit: 'TIME_UNIT_MONTH' }, detail: { limit: 100, used: 30 } }],
    usages: { limit_month_total: { used_ratio: 0.7 } },
  })
  assert.equal(fromWindowedMonth.limits.length, 1)
  assert.equal(fromWindowedMonth.limits[0].remainingPercent, 70)
})

test('equivalent weekly windows keep their counters and inherit only a missing reset', () => {
  const reset = '2027-01-04T00:00:00Z'
  const usages = { limit_7d: { used_ratio: 0.4, reset_time: reset } }
  const detail = { used: '25', limit: '100' }
  for (const [duration, timeUnit] of [
    [168, 'TIME_UNIT_HOUR'], [10080, 'TIME_UNIT_MINUTE'], [7, 'TIME_UNIT_DAY'], [1, 'TIME_UNIT_WEEK'],
  ]) {
    const { limits } = parseKimiUsage({ limits: [{ window: { duration, timeUnit }, detail }], usages })
    assert.equal(limits.length, 1, timeUnit)
    assert.equal(limits[0].remainingPercent, 75)
    assert.equal(limits[0].resetAt, reset)
  }
  const { summary, limits } = parseKimiUsage({ usage: detail, usages })
  assert.equal(limits.length, 0)
  assert.equal(summary.resetAt, reset)
  assert.equal(summary.remainingPercent, 75)
})

test('an existing monthly row keeps its identity and counters and gains the split and missing reset', () => {
  const window = { duration: 1, timeUnit: 'TIME_UNIT_MONTH' }
  const detail = { used: 287, limit: 10_000 }
  const { limit_month_total, limit_month_code } = ratioPayload.usages
  const { limits } = parseKimiUsage({
    limits: [{ name: 'Membership', window, detail }],
    usages: { limit_month_total, limit_month_code },
  })
  assert.deepEqual(limits, [{
    name: 'Membership',
    window: { duration: 1, unit: 'month' },
    used: 287,
    limit: 10_000,
    remaining: 9713,
    remainingPercent: 9713 / 10_000 * 100,
    resetAt: '2027-01-25T00:00:00Z',
    codeUsedPercent: 2.11,
    kimiUsedPercent: 0.76,
  }])
})

test('a conflicting monthly total or reset never replaces legacy data or supplies a misleading split', () => {
  const window = { duration: 1, timeUnit: 'TIME_UNIT_MONTH' }
  const resetTime = '2027-01-01T00:00:00Z'
  const detail = { limit: 100, used: 30, resetTime }
  for (const total of [{ used_ratio: 0.7 }, { used_ratio: 0.3, reset_time: '2027-02-01T00:00:00Z' }]) {
    const { limits } = parseKimiUsage({
      limits: [{ window, detail }],
      usages: { limit_month_total: total, limit_month_code: { used_ratio: 0.2 } },
    })
    assert.equal(limits.length, 1)
    assert.equal(limits[0].remainingPercent, 70)
    assert.equal(limits[0].resetAt, resetTime)
    assert.equal(limits[0].codeUsedPercent, undefined)
    assert.equal(limits[0].kimiUsedPercent, undefined)
  }
})

test('inconsistent monthly shares are omitted before rounding or clamping without hiding the total', () => {
  const reset = '2027-01-01T00:00:00Z'
  for (const code of [
    { used_ratio: 0.55 }, { used_ratio: 0.30001 }, { used_ratio: -0.1 },
    { used_ratio: 0.2, reset_time: '2027-02-01T00:00:00Z' },
  ]) {
    const { limits: [row] } = parseKimiUsage({
      usages: { limit_month_total: { used_ratio: 0.3, reset_time: reset }, limit_month_code: code },
    })
    assert.equal(row.usedPercent, 30)
    assert.equal(row.remainingPercent, 70)
    assert.equal(row.resetAt, reset)
    assert.equal(row.codeUsedPercent, undefined)
    assert.equal(row.kimiUsedPercent, undefined)
  }
})

test('monthly shares allow zero, the entire total, and equivalent reset instants', () => {
  for (const [ratio, code, other] of [[0, 0, 30], [0.3, 30, 0]]) {
    const { limits: [row] } = parseKimiUsage({ usages: {
      limit_month_total: { used_ratio: 0.3, reset_time: '2027-01-01T00:00:00Z' },
      limit_month_code: { used_ratio: ratio, reset_time: '2027-01-01T08:00:00+08:00' },
    } })
    assert.equal(row.codeUsedPercent, code)
    assert.equal(row.kimiUsedPercent, other)
  }
})

test('the monthly split and remaining percentage agree at a rounding boundary', () => {
  const { limits: [row] } = parseKimiUsage({ usages: {
    limit_month_total: { used_ratio: 0.12345 },
    limit_month_code: { used_ratio: 0.04 },
  } })
  assert.equal(row.usedPercent, 12.35)
  assert.equal(row.remainingPercent, 87.65)
  assert.equal(row.codeUsedPercent, 4)
  assert.equal(row.kimiUsedPercent, 8.35)
})

test('malformed ratio entries in usages are ignored and never leak through', () => {
  const parsed = parseKimiUsage({
    usage: { limit: 100, used: 50 },
    usages: {
      limit_5h: { used_ratio: 'not-a-number' },
      limit_month_total: { used_ratio: Number.NaN },
      limit_7d: null,
    },
  })
  assert.deepEqual(parsed.limits, [])
  assert.equal(parsed.summary.remainingPercent, 50)
  const clamped = parseKimiUsage({
    usages: { limit_month_total: { used_ratio: 1.4, reset_time: '' }, limit_month_code: { used_ratio: 0.4 } },
  })
  assert.equal(clamped.limits[0].remainingPercent, 0)
  assert.equal(clamped.limits[0].resetAt, undefined)
  assert.equal(clamped.limits[0].codeUsedPercent, undefined)
  assert.equal(clamped.limits[0].kimiUsedPercent, undefined)
})
