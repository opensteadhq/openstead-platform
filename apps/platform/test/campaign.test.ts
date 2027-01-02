import { test } from 'node:test'
import assert from 'node:assert/strict'
import { campaign, checkClaim, installment, firstTime, discount, claim } from '../src/campaign.ts'
const terms = { name: 'BUILDINPUBLIC', amount: 4500, limit: 25, days: 90, until: '2099-01-01' }
test('validates campaign and rejects unbounded or expired deals', () => {
  campaign.parse(terms)
  for (const patch of [
    { limit: 0 },
    { limit: Infinity },
    { days: 0 },
    { amount: -1 },
    { name: ' ' },
    { until: '2000-01-01' },
  ])
    assert.throws(() => campaign.parse({ ...terms, ...patch }))
})
test('last slot, exhausted campaign and previous subscriber', () => {
  checkClaim(24, 25, false)
  assert.throws(() => checkClaim(25, 25, false))
  assert.throws(() => checkClaim(0, 25, true))
})
test('expires exactly at boundary and never exceeds remaining amount', () => {
  assert.deepEqual(
    [0, 1500, 3000, 4500, 4400].map((x) => installment(4500, x, 1500, 90, 89)),
    [1500, 1500, 1500, 0, 100],
  )
  assert.equal(installment(4500, 0, 1500, 90, 90), 0)
})
const client: any = { subscriptions: { list: () => [] } }
test('previous cancellations disqualify', async () => {
  assert.equal(
    await firstTime({ subscriptions: { list: () => [{ status: 'canceled' }] } } as any, 'cus'),
    false,
  )
})
test('duplicates fail when unique insert conflicts', async () => {
  const rows = [[], [{ max_claims: 25 }], [{ used: 1 }], []]
  await assert.rejects(
    claim((async () => rows.shift()) as any, client, 'cus', 1, 'u', 'hash'),
    /already claimed/,
  )
})
test('checkout retry reuses initial discount', async () => {
  let calls = 0,
    stored = false
  const tx = async ([q]: string[]) => {
    if (q.includes('join openstead'))
      return [{ hash: 'h', expires: new Date(Date.now() + 86400000), cents: 4500 }]
    if (q.includes('insert')) {
      stored = true
      return []
    }
    if (q.includes('sum')) return [{ spent: stored ? 1500 : 0 }]
    return stored ? [{ cents: 1500 }] : []
  }
  const db: any = { begin: (fn: any) => fn(tx) }
  const stripe: any = {
    ...client,
    prices: {
      retrieve: () => ({
        currency: 'usd',
        product: 'pro',
        unit_amount: 1500,
        recurring: { interval: 'month', interval_count: 1 },
      }),
    },
    coupons: {
      create: (v: any) => {
        calls++
        assert.equal(v.amount_off, 1500)
        assert.equal(v.max_redemptions, 1)
      },
    },
  }
  const a = await discount(db, stripe, 'cus', 'price')
  const b = await discount(db, stripe, 'cus', 'price')
  assert.deepEqual(a.discounts, b.discounts)
  assert.equal(calls, 1)
})
import { renewal } from '../src/campaign.ts'
test('renewals ignore non-Pro, non-cycle and already discounted invoices', async () => {
  const old = process.env.STRIPE_PRICE_PRO
  process.env.STRIPE_PRICE_PRO = 'price_pro'
  try {
    let calls = 0
    const db: any = async () => [{ customer: 'cus' }]
    const fake: any = {
      invoices: {
        retrieve: () => {
          calls++
          return { status: 'draft', discounts: ['other'] }
        },
      },
    }
    const event: any = {
      billing_reason: 'subscription_cycle',
      customer: 'cus',
      id: 'in',
      lines: { data: [{ pricing: { price_details: { price: 'price_pro' } } }] },
    }
    await renewal(db, fake, { ...event, billing_reason: 'subscription_create' })
    await renewal(db, fake, { ...event, lines: { data: [] } })
    await renewal(db, fake, event)
    assert.equal(calls, 1)
  } finally {
    if (old) process.env.STRIPE_PRICE_PRO = old
    else delete process.env.STRIPE_PRICE_PRO
  }
})
import { settle, digest } from '../src/campaign.ts'
test('failed invoices never settle credits, paid retries only settle once', async () => {
  const customer = 'cus',
    key = 'initial',
    hash = 'h'
  let paid = false,
    updates = 0
  const db: any = async ([q]: string[]) => {
    if (q.includes('update openstead')) {
      updates++
      paid = true
      return []
    }
    return paid ? [] : [{ hash }]
  }
  const event: any = {
    id: 'inv',
    customer,
    billing_reason: 'subscription_create',
    total_discount_amounts: [
      {
        amount: 1500,
        discount: { source: { coupon: 'os_' + digest(hash + customer + key).slice(0, 36) } },
      },
    ],
  }
  const stripe: any = { invoices: { retrieve: () => event } }
  event.status = 'open'
  await settle(db, stripe, event)
  assert.equal(updates, 0)
  event.status = 'paid'
  await settle(db, stripe, event)
  await settle(db, stripe, event)
  assert.equal(updates, 1)
})
