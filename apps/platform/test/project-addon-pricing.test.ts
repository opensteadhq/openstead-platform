import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  addonBilling,
  advancedMetrics,
  computeAddons,
  recoveryVariants,
} from '../src/project-addon-pricing.ts'
import { checkAddonQuote } from '../src/project-addon-billing.ts'
import { invoiceLineDescription } from '../src/quota-overage-invoices.ts'
import { reportQuerySchema } from '../src/project-report-analytics.ts'
import { isRuntimePath } from '../src/production-network.ts'

test('paid organizations keep advanced Auth even with a spend cap', () => {
  for (const plan of ['pro', 'team']) {
    assert.ok(advancedMetrics(plan).config.set.includes('auth'))
    assert.equal(addonBilling({ billing_plan: plan, spend_cap: true })?.database_overage, null)
  }
  assert.equal(advancedMetrics('free').hasAccess, false)
  assert.equal(advancedMetrics(undefined).hasAccess, false)
  const pro = addonBilling({
    billing_plan: 'pro',
    spend_cap: false,
    overage_enabled: true,
    subscription_status: 'active',
    stripe_customer_id: 'cus_test',
  })
  assert.equal(pro?.database_overage, '$0.15 per GB per month')
  assert.equal(pro?.database_gb, 2)
})

test('only confirmed prices can be billed and existing Micro allocations stay included', () => {
  assert.deepEqual(
    computeAddons().available_addons[0].variants.map((v) => [v.identifier, v.price]),
    [
      ['ci_nano', 0],
      ['ci_micro', 9],
    ]
  )
  assert.equal(computeAddons('micro').selected_addons[0].variant.price, 0)
  assert.equal(computeAddons('micro', 900).selected_addons[0].variant.price, 9)
  assert.deepEqual(
    recoveryVariants.map((v) => v.price),
    [15, 25, 45]
  )
  assert.throws(() => checkAddonQuote('pitr_14', '1500'))
  assert.throws(() => checkAddonQuote('log_drain', undefined))
  checkAddonQuote('replica', '1500')
  assert.match(invoiceLineDescription('ADDON_ci_micro'), /Micro compute/)
  assert.throws(() => invoiceLineDescription('ADDON_invalid'))
})

test('PITR status and changes go to the runtime, with bounded open-ended log windows', () => {
  const base = '/platform/database/0123456789abcdef0123/backups/pitr'
  assert.ok(isRuntimePath(base + '/status'))
  assert.ok(isRuntimePath(base + '/config'))
  assert.equal(isRuntimePath(base + '/unexpected'), false)
  const request = {
    sql: 'select count(*) from auth_logs',
    iso_timestamp_start: new Date(Date.now() - 60000).toISOString(),
    iso_timestamp_end: '',
  }
  assert.ok(
    Date.parse(reportQuerySchema.parse(request).iso_timestamp_end) >
      Date.parse(request.iso_timestamp_start)
  )
  assert.equal(
    reportQuerySchema.safeParse({ ...request, iso_timestamp_end: 'invalid' }).success,
    false
  )
  assert.equal(
    reportQuerySchema.safeParse({ ...request, iso_timestamp_start: '2020-01-01T00:00:00Z' })
      .success,
    false
  )
})
