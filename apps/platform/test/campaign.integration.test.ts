import { test } from 'node:test'
import assert from 'node:assert/strict'
import postgres from 'postgres'
import { claim, digest } from '../src/campaign.ts'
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
            hash,
          ),
        )
      await redeem(1)
      await assert.rejects(redeem(1, 2), /already claimed/)
      await assert.rejects(redeem(2, 1), /already claimed/)
      const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => redeem(i + 2)))
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 24)
      assert.equal((await db`select count(*)::int as n from openstead.pro_claims`)[0].n, 25)
    } finally {
      await db.end()
    }
  },
)
