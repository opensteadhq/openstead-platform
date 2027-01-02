import { test } from 'node:test'
import assert from 'node:assert/strict'
import postgres from 'postgres'
import { claim, digest, discount, previewCredit, renewal, settle } from '../src/campaign.ts'
import { migrateBilling } from '../src/billing-schema.ts'
const url = process.env.CAMPAIGN_TEST_DB
test(
  'concurrent claims stop at the last seat and duplicate identities fail',
  { skip: !url },
  async () => {
    if (!url || new URL(url).hostname !== '127.0.0.1' || new URL(url).pathname !== '/campaign_test')
      throw Error('local disposable DB only')
    const db = postgres(url, { max: 10, onnotice: () => {} })
    try {
      await db`create schema openstead`
      await db`create schema auth`
      await db`create table auth.users(id uuid primary key)`
      await db`create table openstead.organizations(id bigint primary key)`
      await db.begin(migrateBilling)
      await db.begin(migrateBilling)
      const hash = digest('LOCALTEST')
      await db`insert into openstead.pro_campaigns values(${hash},4500,25,90,now()+interval '60 days')`
      const redeem = (i: number, u = i) =>
        db.begin((tx) =>
          claim(
            tx,
            { subscriptions: { list: () => [] } } as any,
            'cus' + i,
            i,
            '00000000-0000-0000-0000-' + String(u).padStart(12, '0'),
            hash
          )
        )
      await redeem(1)
      await assert.rejects(redeem(1, 2), /already claimed/)
      await assert.rejects(redeem(2, 1), /already claimed/)
      const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => redeem(i + 2)))
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 24)
      assert.equal((await db`select count(*)::int as n from openstead.pro_claims`)[0].n, 25)
      // Exercise the real ledger with Stripe responses for a $29 Pro subscription.
      const coupons = new Map<string, number>()
      const invoices = new Map<string, any>()
      const stripe: any = {
        subscriptions: {
          list: () => [],
          retrieve: () => ({ metadata: { openstead_campaign: hash } }),
        },
        prices: {
          retrieve: () => ({
            currency: 'usd',
            unit_amount: 2900,
            product: 'pro',
            recurring: { interval: 'month', interval_count: 1 },
          }),
        },
        coupons: { create: ({ id, amount_off }: any) => coupons.set(id, amount_off) },
        invoices: {
          retrieve: (id: string) => invoices.get(id),
          update: (id: string, body: any) => Object.assign(invoices.get(id), body),
        },
      }
      const preview = await previewCredit(db, stripe, 'cus1', 2900)
      assert.equal(preview?.applied_cents, 2900)
      assert.equal(preview?.remaining_cents, 1600)
      assert.equal(coupons.size, 0)
      const first = await discount(db, stripe, 'cus1', 'pro')
      assert.equal(first.applied_cents, 2900)
      assert.equal((await previewCredit(db, stripe, 'cus1', 2900))?.remaining_cents, 1600)
      const pay = async (id: string, reason: string, coupon: string) => {
        const invoice = {
          id,
          customer: 'cus1',
          status: 'paid',
          billing_reason: reason,
          total_discount_amounts: [
            { amount: coupons.get(coupon), discount: { source: { coupon } } },
          ],
        }
        invoices.set(id, invoice)
        await settle(db, stripe, invoice as any)
        await settle(db, stripe, invoice as any)
      }
      await pay('in_first', 'subscription_create', first.discounts![0].coupon)
      const old = process.env.STRIPE_PRICE_PRO
      process.env.STRIPE_PRICE_PRO = 'pro'
      try {
        for (const id of ['in_second', 'in_third']) {
          const event: any = {
            id,
            customer: 'cus1',
            billing_reason: 'subscription_cycle',
            status: 'draft',
            subtotal: 2900,
            discounts: [],
            parent: { subscription_details: { subscription: 'sub' } },
            lines: { data: [{ pricing: { price_details: { price: 'pro' } } }] },
          }
          invoices.set(id, event)
          await renewal(db, stripe, event)
          await renewal(db, stripe, event)
          if (id === 'in_second') {
            const coupon = event.discounts[0].coupon
            assert.equal(2900 - coupons.get(coupon)!, 1300)
            await pay(id, 'subscription_cycle', coupon)
          } else assert.equal(event.discounts.length, 0)
        }
        assert.equal(coupons.size, 2)
        assert.equal(
          (await db`select sum(paid_cents)::int as n from openstead.pro_uses`)[0].n,
          4500
        )
      } finally {
        if (old === undefined) delete process.env.STRIPE_PRICE_PRO
        else process.env.STRIPE_PRICE_PRO = old
      }
    } finally {
      await db.end()
    }
  }
)
