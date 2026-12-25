import assert from 'node:assert/strict'
import test from 'node:test'

import { formatKimiComposerQuota, selectKimiComposerQuota } from '../src/composer-quota.js'

test('composer quota selects and formats 5-hour and 7-day remaining windows uniformly', () => {
  const usage = {
    summary: { window: { duration: 1, unit: 'week' }, remainingPercent: 64, resetAt: '2026-08-03T00:00:00Z' },
    limits: [
      { window: { duration: 5, unit: 'hour' }, remainingPercent: 82, resetAt: '2026-07-29T00:00:00Z' },
      { window: { duration: 1, unit: 'day' }, remainingPercent: 12 },
    ],
  }
  const quota = selectKimiComposerQuota(usage)
  assert.equal(quota.fiveHour.remainingPercent, 82)
  assert.equal(quota.sevenDay.remainingPercent, 64)
  assert.equal(formatKimiComposerQuota(quota), '5h 82%　7d 64%')
})

test('composer quota tolerates one missing window and rejects malformed values', () => {
  assert.equal(formatKimiComposerQuota(selectKimiComposerQuota({
    summary: null,
    limits: [{ window: { duration: 5, unit: 'hour' }, remainingPercent: 42.4 }],
  })), '5h 42%')
  assert.equal(selectKimiComposerQuota({
    summary: { window: { duration: 1, unit: 'week' }, remainingPercent: 101 },
    limits: [],
  }), undefined)
})

test('composer quota includes monthly window alongside 5h and 7d', () => {
  const parsed = {
    summary: null,
    limits: [
      { window: { duration: 5, unit: 'hour' }, remainingPercent: 99, resetAt: '2026-12-24T18:45:45Z' },
      { window: { duration: 168, unit: 'hour' }, remainingPercent: 75 },
      { window: { duration: 1, unit: 'month' }, remainingPercent: 97.13, resetAt: '2027-01-25T00:00:00Z' },
    ],
  }
  const quota = selectKimiComposerQuota(parsed)
  assert.equal(quota.monthly.remainingPercent, 97.13)
  assert.equal(formatKimiComposerQuota(quota), '5h 99%　7d 75%　mo 97%')
  assert.equal(formatKimiComposerQuota({ fiveHour: quota.fiveHour, monthly: quota.monthly }), '5h 99%　mo 97%')
  assert.equal(formatKimiComposerQuota(selectKimiComposerQuota({
    limits: [{ window: { duration: 1, unit: 'month' }, remainingPercent: 50 }],
  })), 'mo 50%')
  assert.equal(selectKimiComposerQuota({
    limits: [{ window: { duration: 2, unit: 'month' }, remainingPercent: 50 }],
  }), undefined)
})
