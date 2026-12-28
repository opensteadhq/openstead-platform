import assert from 'node:assert/strict'
import { test } from 'node:test'
import { entitlements, reserveRealtimeConnection } from '../src/plan-entitlements.ts'
import { quotaDecision } from '../src/quota-policy.ts'

test('paid plan quotas respect spend caps', () => {
  for (const [plan, metric, limit] of [
    ['pro', 'EGRESS', 20e9],
    ['team', 'EGRESS', 50e9],
    ['pro', 'STORAGE_SIZE', 20e9],
    ['team', 'STORAGE_SIZE', 100e9],
    ['pro', 'DATABASE_SIZE', 2e9],
    ['team', 'DATABASE_SIZE', 5e9],
    ['pro', 'AUTH_EMAILS', 1000],
    ['team', 'AUTH_EMAILS', 5000],
    ['pro', 'REALTIME_MESSAGES', 1000000],
    ['team', 'REALTIME_MESSAGES', 3000000],
    ['pro', 'MONTHLY_ACTIVE_USERS', 10000],
    ['team', 'MONTHLY_ACTIVE_USERS', 25000],
  ] as const) {
    assert.equal(quotaDecision(plan, false, metric, limit - 1).blocked, false)
    assert.equal(quotaDecision(plan, true, metric, limit).blocked, true)
    assert.equal(quotaDecision(plan, false, metric, limit).blocked, false)
  }
})

test('Realtime connection slots are pooled by organization and released exactly once', () => {
  const release = Array.from({ length: 100 }, () => reserveRealtimeConnection('org-a', 'pro'))
  assert.throws(() => reserveRealtimeConnection('org-a', 'pro'))
  const other = reserveRealtimeConnection('org-b', 'pro')
  release[0]()
  release[0]()
  const replacement = reserveRealtimeConnection('org-a', 'pro')
  assert.throws(() => reserveRealtimeConnection('org-a', 'pro'))
  replacement()
  other()
  release.forEach((r) => r())
  assert.equal(entitlements('pro').projects, 1)
  assert.equal(entitlements('team').projects, 2)
  assert.equal(entitlements('pro').members, 3)
  assert.equal(entitlements('team').members, 10)
})
