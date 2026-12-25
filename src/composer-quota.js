import { quotaWindowKey } from './quota-window.js'

function displayable(row) {
  return Number.isFinite(row?.remainingPercent)
    && row.remainingPercent >= 0
    && row.remainingPercent <= 100
}

/** Select the Kimi plan windows rendered beside the conversation input. */
export function selectKimiComposerQuota(usage) {
  const rows = [usage?.summary, ...(Array.isArray(usage?.limits) ? usage.limits : [])]
  const quota = {}
  for (const row of rows) {
    if (!displayable(row)) continue
    const key = quotaWindowKey(row.window)
    if (key !== undefined) quota[key] ??= row
  }
  return Object.keys(quota).length > 0 ? quota : undefined
}

export function formatKimiComposerQuota(quota) {
  if (quota === undefined) return undefined
  const parts = []
  if (quota.fiveHour !== undefined) parts.push(`5h ${Math.round(quota.fiveHour.remainingPercent)}%`)
  if (quota.sevenDay !== undefined) parts.push(`7d ${Math.round(quota.sevenDay.remainingPercent)}%`)
  if (quota.monthly !== undefined) parts.push(`mo ${Math.round(quota.monthly.remainingPercent)}%`)
  return parts.length === 0 ? undefined : parts.join('　')
}
