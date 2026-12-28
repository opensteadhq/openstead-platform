import { sizeMinuteCost } from '../src/quota-size-billing.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { overageCost, quotaPrices, incrementalOverageCost, usageOveragesEnabled } from '../src/quota-pricing.ts'

test('prices only resources exceeding the included plan allowance', () => {
  assert.equal(overageCost('pro', 'EGRESS', 20e9), 0)
  assert.equal(overageCost('pro', 'EGRESS', 35e9), 1.2)
  assert.equal(overageCost('pro', 'FUNCTION_INVOCATIONS', 3e6), 2)
  assert.equal(overageCost('team', 'REALTIME_MESSAGES', 4e6), 2.5)
  assert.equal(overageCost('pro', 'MONTHLY_ACTIVE_USERS', 11000), 3)
  assert.equal(overageCost('pro', 'AUTH_EMAILS', 2000), 1)
  assert.equal(overageCost('pro', 'DATABASE_SIZE', 3e9), .15)
  assert.equal(overageCost('pro', 'STORAGE_SIZE', 21e9), .025)
  assert.equal(Object.keys(quotaPrices).length, 10)
})

test('only newly consumed excess is charged and paid opt-in is required', () => {
  assert.equal(incrementalOverageCost('pro', 'EGRESS', 19e9, 2e9), 0.08)
  assert.equal(incrementalOverageCost('pro', 'EGRESS', 15e9, 2e9), 0)
  const account = { plan: 'pro', spend_cap: false, overage_enabled: true, subscription_status: 'active', stripe_customer_id: 'cus_test' }
  assert.equal(usageOveragesEnabled(account), true)
  assert.equal(usageOveragesEnabled({ ...account, overage_enabled: false }), false)
  assert.equal(usageOveragesEnabled({ ...account, subscription_status: 'past_due' }), false)
  assert.equal(usageOveragesEnabled({ ...account, spend_cap: true }), false)
  assert.equal(usageOveragesEnabled({ ...account, plan: 'free' }), false)
})

test('capacity is prorated over the billing period and database allowances are per project', () => {
  const start = new Date('2026-12-01T00:00:00Z')
  const end = new Date('2027-01-01T00:00:00Z')
  const minutes = 31 * 24 * 60
  const costs = sizeMinuteCost('pro', [3e9, 1e9], 21e9, start, end, start)
  assert.equal(costs.DATABASE_SIZE, 0.15 / minutes)
  assert.equal(costs.STORAGE_SIZE, 0.025 / minutes)
})

test('new metrics include separate allowances and charge the approved rates', () => {
  assert.equal(overageCost('pro','CACHED_EGRESS',30e9),0.3)
  assert.equal(overageCost('team','REALTIME_PEAK_CONNECTIONS',3000),10)
  assert.equal(overageCost('free','FUNCTION_EXECUTION_DURATION',11*3600000000),0.06)
})
