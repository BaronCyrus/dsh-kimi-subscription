import { DEFAULT_KIMI_REGION, kimiRegionSite, kimiRegionSiteOfAuth } from './kimi-region.js'
import { ambientFetch, waitForSharedRequest } from './shared-request.js'

/** The mainland-China endpoint; a credential's region picks the one it reads. */
export const KIMI_USAGE_URL = kimiRegionSite(DEFAULT_KIMI_REGION).usageUrl
export const DEFAULT_USAGE_TTL_MS = 60_000
export const DEFAULT_USAGE_TIMEOUT_MS = 15_000

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const clone = value => structuredClone(value)

function integer(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return Math.trunc(parsed)
  }
  return undefined
}

function nameFrom(value) {
  return record(value) && typeof value.name === 'string' && value.name.length > 0 ? value.name : undefined
}

function resetAtFrom(value) {
  return record(value) && typeof value.resetTime === 'string' && value.resetTime.length > 0
    ? value.resetTime
    : undefined
}

function normalizeUnit(value) {
  switch (value) {
    case 'TIME_UNIT_MINUTE': return 'minute'
    case 'TIME_UNIT_HOUR': return 'hour'
    case 'TIME_UNIT_DAY': return 'day'
    case 'TIME_UNIT_WEEK': return 'week'
    case 'TIME_UNIT_MONTH': return 'month'
    default: return undefined
  }
}

function windowFrom(value) {
  if (!record(value)) return undefined
  const duration = integer(value.duration)
  const unit = normalizeUnit(value.timeUnit)
  if (duration === undefined || duration <= 0 || unit === undefined) return undefined
  if (unit === 'minute' && duration >= 60 && duration % 60 === 0) {
    return { duration: duration / 60, unit: 'hour' }
  }
  return { duration, unit }
}

function usageRow(value, extra = {}) {
  if (!record(value)) return null
  const used = integer(value.used)
  const limit = integer(value.limit)
  if (used === undefined && limit === undefined) return null
  const normalizedUsed = Math.max(0, used ?? 0)
  const normalizedLimit = Math.max(0, limit ?? 0)
  const remaining = Math.max(0, normalizedLimit - normalizedUsed)
  const remainingPercent = normalizedLimit > 0
    ? Math.max(0, Math.min(100, remaining / normalizedLimit * 100))
    : 0
  return {
    ...(extra.name ?? nameFrom(value) ? { name: extra.name ?? nameFrom(value) } : {}),
    ...(extra.window ? { window: extra.window } : {}),
    used: normalizedUsed,
    limit: normalizedLimit,
    remaining,
    remainingPercent,
    ...(resetAtFrom(value) ? { resetAt: resetAtFrom(value) } : {}),
  }
}

const FIXED_POINT_CENTS = 1_000_000

function fixedPointToCents(value) {
  const cents = value / FIXED_POINT_CENTS
  if (cents > 0 && cents < 1) return 1
  return Math.round(cents)
}

function money(value) {
  if (!record(value)) return null
  const cents = integer(value.priceInCents)
  if (cents === undefined) return null
  return {
    cents,
    currency: typeof value.currency === 'string' && value.currency.length > 0 ? value.currency : '',
  }
}

function boosterWallet(value) {
  if (!record(value) || !record(value.balance) || value.balance.type !== 'BOOSTER') return null
  const amount = integer(value.balance.amount)
  if (amount === undefined || amount <= 0) return null
  const amountLeft = integer(value.balance.amountLeft)
  const monthlyLimit = money(value.monthlyChargeLimit)
  const monthlyUsed = money(value.monthlyUsed)
  return {
    balanceCents: amountLeft === undefined ? 0 : fixedPointToCents(amountLeft),
    totalCents: fixedPointToCents(amount),
    monthlyChargeLimitEnabled: value.monthlyChargeLimitEnabled === true,
    monthlyChargeLimitCents: monthlyLimit?.cents ?? 0,
    monthlyUsedCents: monthlyUsed?.cents ?? 0,
    currency: monthlyLimit?.currency || monthlyUsed?.currency || 'USD',
  }
}

/** Normalize the official /usages payload into small client-owned JSON. */
function ratioValue(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(1, value))
}

/**
 * Ratio-only quota windows in `usages` report `used_ratio` (0..1) and
 * `reset_time` instead of integer `used`/`limit`. Express them on a 0–100
 * percentage scale and keep the exact percentage for display.
 */
function ratioUsageRow(value, extra = {}) {
  if (!record(value)) return null
  const ratio = ratioValue(value.used_ratio)
  if (ratio === undefined) return null
  const usedPercent = Math.round(ratio * 10_000) / 100
  return {
    ...(extra.window ? { window: extra.window } : {}),
    used: usedPercent,
    limit: 100,
    remaining: Math.max(0, Math.round((100 - usedPercent) * 100) / 100),
    remainingPercent: Math.max(0, Math.min(100, Math.round((1 - ratio) * 10_000) / 100)),
    usedPercent,
    ...(typeof value.reset_time === 'string' && value.reset_time.length > 0 ? { resetAt: value.reset_time } : {}),
  }
}

function windowKey(window) {
  if (!window) return ''
  if (window.unit === 'minute') return `${window.duration}min`
  if (window.unit === 'hour') return `${window.duration}h`
  if (window.unit === 'day') return `${window.duration}d`
  if (window.unit === 'week') return `${window.duration * 7}d`
  if (window.unit === 'month') return `month:${window.duration}`
  return `${window.duration}${window.unit}`
}

export function parseKimiUsage(payload) {
  if (!record(payload)) return { summary: null, limits: [], extraUsage: null }
  let summary = usageRow(payload.usage)
  if (summary !== null && summary.window === undefined) {
    summary = { ...summary, window: { duration: 1, unit: 'week' } }
  }
  const limits = []
  if (Array.isArray(payload.limits)) {
    for (const item of payload.limits) {
      if (!record(item)) continue
      const row = usageRow(item.detail, {
        name: nameFrom(item),
        window: windowFrom(item.window),
      })
      if (row !== null) limits.push(row)
    }
  }
  // Newer plans report ratio-based quotas under `usages`: `limit_5h` and
  // `limit_7d` mirror the legacy windows when those are absent, and
  // `limit_month_total` / `limit_month_code` carry the monthly limit and its
  // Code share (the remainder is other Kimi usage). Never duplicate a window
  // already returned in `usage` or `limits`.
  if (record(payload.usages)) {
    const seenWindows = new Set([summary, ...limits].map(row => windowKey(row?.window)).filter(Boolean))
    const fiveHour = ratioUsageRow(payload.usages.limit_5h, { window: { duration: 5, unit: 'hour' } })
    if (fiveHour !== null && !seenWindows.has('5h')) limits.unshift(fiveHour)
    const sevenDay = ratioUsageRow(payload.usages.limit_7d, { window: { duration: 7, unit: 'day' } })
    if (sevenDay !== null && !seenWindows.has('7d')) limits.push(sevenDay)
    if (!seenWindows.has('month:1')) {
      const monthTotal = ratioUsageRow(payload.usages.limit_month_total, { window: { duration: 1, unit: 'month' } })
      if (monthTotal !== null) {
        const monthCode = ratioUsageRow(payload.usages.limit_month_code)
        if (monthCode !== null) {
          monthTotal.codeUsedPercent = monthCode.usedPercent
          monthTotal.kimiUsedPercent = Math.max(0, Math.round((monthTotal.usedPercent - monthCode.usedPercent) * 100) / 100)
        }
        limits.push(monthTotal)
      }
    }
  }
  return {
    summary,
    limits,
    extraUsage: boosterWallet(payload.boosterWallet),
  }
}

/** Derive a host-side Bearer header from an auth-models resolution. Never logged. */
export function authorizationHeader(resolution) {
  const auth = resolution?.auth
  if (!record(auth)) return undefined
  if (typeof auth.apiKey === 'string' && auth.apiKey.length > 0) return `Bearer ${auth.apiKey}`
  if (!record(auth.headers)) return undefined
  for (const [name, value] of Object.entries(auth.headers)) {
    if (name.toLowerCase() === 'authorization' && typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

function statusError(status) {
  if (status === 401) return new Error('Kimi Code subscription sign-in needs to be renewed')
  if (status === 402 || status === 403) return new Error('Kimi Code subscription quota is currently unavailable')
  return new Error('Could not read Kimi Code subscription usage')
}

/**
 * Cached, single-flight usage reader. Credentials and response bodies stay
 * host-only. Usage is read from the region the credential belongs to.
 */
export function createKimiUsageReader({
  getAuth,
  fetchImpl = ambientFetch,
  now = Date.now,
  ttlMs = DEFAULT_USAGE_TTL_MS,
  timeoutMs = DEFAULT_USAGE_TIMEOUT_MS,
} = {}) {
  if (typeof getAuth !== 'function') throw new Error('Kimi usage reader requires getAuth')
  if (typeof fetchImpl !== 'function') throw new Error('Kimi usage reader requires fetch')
  let cached
  let inFlight
  let generation = 0

  const load = async signal => {
    signal?.throwIfAborted()
    const resolution = await getAuth()
    const authorization = authorizationHeader(resolution)
    if (authorization === undefined) throw new Error('Kimi Code subscription is not connected')
    const { usageUrl } = kimiRegionSiteOfAuth(resolution.auth)
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const requestSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
    const response = await fetchImpl(usageUrl, {
      headers: { Authorization: authorization, Accept: 'application/json' },
      redirect: 'error',
      signal: requestSignal,
    })
    if (!response.ok) throw statusError(response.status)
    const payload = await response.json()
    return { ...parseKimiUsage(payload), fetchedAt: now() }
  }

  return Object.freeze({
    async read({ force = false, signal } = {}) {
      signal?.throwIfAborted()
      if (!force && cached !== undefined && now() - cached.fetchedAt < ttlMs) return clone(cached)
      const createPending = requestSignal => {
        const observedGeneration = generation
        return load(requestSignal).then(value => {
          if (generation === observedGeneration) cached = value
          return value
        })
      }
      if (force) return clone(await createPending(signal))
      const pending = inFlight ?? createPending()
      if (inFlight === undefined) {
        inFlight = pending
        const clear = () => {
          if (inFlight === pending) inFlight = undefined
        }
        void pending.then(clear, clear)
      }
      return clone(await waitForSharedRequest(pending, signal))
    },
    invalidate() {
      generation += 1
      cached = undefined
    },
  })
}
