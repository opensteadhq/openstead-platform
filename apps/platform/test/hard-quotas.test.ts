import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import { sql } from '../src/database.ts'
import { recordQuotaUsage, quotaState, enforceGatewayQuota } from '../src/quota-worker.ts'
import { consumeQuota } from '../src/quota-consumption.ts'
import { resourceLimits } from '../src/project-resource-limits.ts'
const ref = randomBytes(10).toString('hex'),
  tag = 'hard-quota-' + ref
let org: number
after(async () => {
  if (org) {
    await sql`delete from openstead.usage_overage_charges where organization_id=${org}`
    await sql`delete from openstead.projects where organization_id=${org}`
    await sql`delete from openstead.organizations where id=${org}`
  }
  await sql.end()
})
test('hard transfer allocations serialize and reject reuse with a different quantity', async () => {
  const [o] =
    await sql`insert into openstead.organizations(slug,name,billing_email) values(${tag},'Hard quota test',${tag + '@example.test'}) returning id`
  org = Number(o.id)
  await sql`insert into openstead.projects(ref,organization_id,name,status) values(${ref},${org},'Hard quota test','PAUSED')`
  await recordQuotaUsage(ref, 'EGRESS', 5e9 - 3, tag + '-seed')
  const results = await Promise.allSettled(
    Array.from({ length: 12 }, () => consumeQuota(ref, 'EGRESS', 2))
  )
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal((await quotaState(ref, 'EGRESS')).quantity, 5e9 - 1)
  await consumeQuota(ref, 'EGRESS', 1, tag + '-last')
  await consumeQuota(ref, 'EGRESS', 1, tag + '-last')
  assert.equal((await quotaState(ref, 'EGRESS')).quantity, 5e9)
  await assert.rejects(() => consumeQuota(ref, 'EGRESS', 2, tag + '-last'))
})
test('HTTP streaming stops before an over-budget chunk is forwarded', async () => {
  await sql`delete from openstead.quota_usage where organization_id=${org}`
  await sql`delete from openstead.quota_usage_events where organization_id=${org}`
  await recordQuotaUsage(ref, 'EGRESS', 5e9 - 3, tag + '-stream')
  let cancelled = false
  const app = new Hono()
  app.use('*', enforceGatewayQuota)
  app.get(
    '*',
    () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(new Uint8Array([1, 2]))
          },
          cancel() {
            cancelled = true
          },
        })
      )
  )
  const response = await app.request('/project/' + ref + '/rest/v1/items'),
    reader = response.body!.getReader()
  assert.deepEqual([...(await reader.read()).value!], [1, 2])
  await assert.rejects(() => reader.read())
  assert.equal(cancelled, true)
  assert.equal((await quotaState(ref, 'EGRESS')).quantity, 5e9 - 1)
})
test('compute resource policy bounds supported CPU, memory and process counts', () => {
  assert.deepEqual(resourceLimits('nano'), { memory: 536870912, cpus: 0.5, pids: 128 })
  assert.deepEqual(resourceLimits('micro'), { memory: 1073741824, cpus: 1, pids: 128 })
  assert.throws(() => resourceLimits('unbounded'))
})

test('paid beta quotas remain enforced when the legacy spend cap is disabled', async () => {
  await sql`insert into openstead.billing_accounts(organization_id,plan,spend_cap) values(${org},'pro',false)`
  await recordQuotaUsage(ref, 'EGRESS', 20e9, tag + '-paid')
  await assert.rejects(() => consumeQuota(ref, 'EGRESS', 1))
  await sql`update openstead.billing_accounts set spend_cap=true where organization_id=${org}`
  await assert.rejects(
    () => consumeQuota(ref, 'EGRESS', 1),
    (e: unknown) => (e as { status?: number }).status === 402
  )
})

test('active paid opt-in meters excess exactly once and restores enforcement when capped', async () => {
  const start = new Date(Date.now() - 60_000)
  const end = new Date(Date.now() + 86_400_000)
  await sql`update openstead.billing_accounts set stripe_customer_id=${'cus_' + ref},subscription_status='active',overage_enabled=true,spend_cap=false,period_start=${start},period_end=${end} where organization_id=${org}`
  await recordQuotaUsage(ref, 'EGRESS', 20e9 - 1e9, tag + '-overage-seed')
  await consumeQuota(ref, 'EGRESS', 2e9, tag + '-overage')
  await consumeQuota(ref, 'EGRESS', 2e9, tag + '-overage')
  const [charge] = await sql`select amount_usd::float8 as amount from openstead.usage_overage_charges where organization_id=${org} and metric='EGRESS'`
  assert.equal(charge.amount, 0.08)
  await sql`update openstead.billing_accounts set spend_cap=true where organization_id=${org}`
  await assert.rejects(() => consumeQuota(ref, 'EGRESS', 1), (e: unknown) => (e as {status?:number}).status === 402)
})
