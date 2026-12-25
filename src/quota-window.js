const WINDOW_SECONDS = Object.freeze({ minute: 60, hour: 3600, day: 86_400, week: 604_800 })

/** Match the same plan windows in the Host and the composer. A month is a calendar unit. */
export function quotaWindowKey(window) {
  const duration = window?.duration
  if (!Number.isFinite(duration) || duration <= 0) return undefined
  if (window.unit === 'month') return duration === 1 ? 'monthly' : undefined
  const factor = WINDOW_SECONDS[window.unit]
  if (!Number.isFinite(factor)) return undefined
  switch (duration * factor) {
    case 5 * 3600: return 'fiveHour'
    case 7 * 86_400: return 'sevenDay'
    default: return undefined
  }
}
