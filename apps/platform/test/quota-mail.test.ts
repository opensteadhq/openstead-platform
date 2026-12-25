import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Hono } from 'hono'
import type Stripe from 'stripe'
import { config } from '../src/config.ts'
import { sql } from '../src/database.ts'
import { quotaDecision, quotaPeriod } from '../src/quota-policy.ts'
import {
  recordQuotaUsage,
  quotaState,
  enforceGatewayQuota,
  reserveFunctionInvocation,
  notifyQuotaProject,
} from '../src/quota-worker.ts'
import { enqueueMail, runMailDelivery, mailRetryDelay } from '../src/mail-worker.ts'
import { queueBillingNotification } from '../src/billing-mail.ts'
const tag = 'quota-mail-' + randomBytes(6).toString('hex'),
  ref = randomBytes(10).toString('hex'),
  recipient = tag + '@example.test'
let org: number
after(async () => {
  await sql`delete from openstead.account_mail where recipient like ${tag + '%'}`
  if (org) {
    await sql`delete from openstead.projects where organization_id=${org}`
    await sql`delete from openstead.organizations where id=${org}`
  }
  await sql.end()
})
test('quota boundaries, spend caps, UTC rollover and retry backoff', () => {
  assert.equal(quotaDecision('free', false, 'EGRESS', 5e9).blocked, true)
  assert.equal(quotaDecision('pro', false, 'EGRESS', 250e9).blocked, false)
  assert.equal(quotaDecision('pro', true, 'EGRESS', 250e9).blocked, true)
  assert.equal(quotaDecision('free', true, 'EGRESS', 4e9).threshold, 80)
  assert.equal(quotaDecision('free', true, 'EGRESS', 3999999999).threshold, 0)
  assert.equal(
    quotaPeriod(new Date('2026-02-28T23:59:59Z')).toISOString(),
    '2026-02-01T00:00:00.000Z'
  )
  assert.equal(
    quotaPeriod(new Date('2026-03-01T00:00:00Z')).toISOString(),
    '2026-03-01T00:00:00.000Z'
  )
  assert.throws(() => quotaDecision('unknown', false, 'EGRESS', 0))
  assert.equal(mailRetryDelay(1), 60)
  assert.equal(mailRetryDelay(10), 30720)
  assert.equal(mailRetryDelay(99), 86400)
})
test('durable usage deduplication, period isolation, blocked requests and recovery', async () => {
  const [o] =
    await sql`insert into openstead.organizations(slug,name,billing_email) values(${tag},'Quota worker test',${recipient}) returning id`
  org = Number(o.id)
  await sql`insert into openstead.projects(ref,organization_id,name,status) values(${ref},${org},'Quota worker test','PAUSED')`
  await sql`insert into openstead.billing_accounts(organization_id,stripe_customer_id) values(${org},${'cus_' + tag})`
  await Promise.all([
    recordQuotaUsage(ref, 'EGRESS', 5e9, tag),
    recordQuotaUsage(ref, 'EGRESS', 5e9, tag),
  ])
  assert.equal((await quotaState(ref, 'EGRESS')).quantity, 5e9)
  assert.equal((await quotaState(ref, 'EGRESS')).blocked, true)
  await recordQuotaUsage(ref, 'EGRESS', 9e9, tag + '-old', new Date('2020-01-02T00:00:00Z'))
  assert.equal((await quotaState(ref, 'EGRESS')).quantity, 5e9)
  const app = new Hono()
  app.use('*', enforceGatewayQuota)
  app.all('*', (c) => c.text('ok'))
  assert.equal((await app.request('/project/' + ref + '/rest/v1/items')).status, 402)
  const removal = await app.request('/project/' + ref + '/storage/v1/object/bucket/file', {
    method: 'DELETE',
  })
  assert.equal(removal.status, 200)
  await removal.text()
  const recover = await app.request('/project/' + ref + '/auth/v1/recover', { method: 'POST' })
  assert.equal(recover.status, 200)
  await recover.text()
  await sql`update openstead.billing_accounts set plan='pro' where organization_id=${org}`
  assert.equal((await quotaState(ref, 'EGRESS')).blocked, false)
  await assert.rejects(() => recordQuotaUsage(ref, 'EGRESS', -1))
  await recordQuotaUsage(ref, 'FUNCTION_INVOCATIONS', 1999999, tag + '-functions')
  const results = await Promise.allSettled([
    reserveFunctionInvocation(ref),
    reserveFunctionInvocation(ref),
  ])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal((await quotaState(ref, 'FUNCTION_INVOCATIONS')).quantity, 2000000)
})
test('mail validation, enqueue deduplication and real SMTP delivery', async () => {
  await assert.rejects(() => enqueueMail(recipient, 'Injected\r\nheader', 'body'))
  await enqueueMail(
    recipient,
    'Openstead worker acceptance',
    'Disposable delivery verification.',
    tag + '-smtp'
  )
  await enqueueMail(
    recipient,
    'Openstead worker acceptance',
    'Disposable delivery verification.',
    tag + '-smtp'
  )
  const [count] =
    await sql`select count(*)::int as n from openstead.account_mail where dedup_key=${tag + '-smtp'}`
  assert.equal(count.n, 1)
  await runMailDelivery(undefined, [recipient, tag + '-billing@example.test'])
  const [sent] =
    await sql`select sent_at from openstead.account_mail where dedup_key=${tag + '-smtp'}`
  assert.ok(sent.sent_at)
  const list = await (await fetch('http://localhost:8025/api/v1/messages')).json()
  assert.ok(
    list.messages.some(
      (m: { Subject: string; To: { Address: string }[] }) =>
        m.Subject === 'Openstead worker acceptance' && m.To.some((t) => t.Address === recipient)
    )
  )
})
test('failed email retries without starvation and parallel workers claim once', async () => {
  const bad = tag + '-bad@example.test',
    good = tag + '-good@example.test'
  await enqueueMail(bad, 'Openstead retry test', 'Retry me.', tag + '-bad')
  await enqueueMail(good, 'Openstead retry test', 'Deliver me.', tag + '-good')
  const delivered: string[] = []
  const delivery = async (to: string) => {
    if (to === bad) throw new Error('Provider unavailable')
    delivered.push(to)
  }
  await Promise.all([
    runMailDelivery(delivery, [bad, good]),
    runMailDelivery(delivery, [bad, good]),
  ])
  const [failed] =
    await sql`select attempts,sent_at,next_attempt_at,last_error from openstead.account_mail where dedup_key=${tag + '-bad'}`
  assert.equal(failed.attempts, 1)
  assert.equal(failed.sent_at, null)
  assert.ok(new Date(failed.next_attempt_at) > new Date())
  assert.ok(failed.last_error)
  assert.equal(delivered.filter((x) => x === good).length, 1)
  await sql`update openstead.account_mail set attempts=9,next_attempt_at=now() where dedup_key=${tag + '-bad'}`
  await runMailDelivery(delivery, [bad, good])
  const [parked] =
    await sql`select attempts,failed_at from openstead.account_mail where dedup_key=${tag + '-bad'}`
  assert.equal(parked.attempts, 10)
  assert.ok(parked.failed_at)
})
test('billing webhook notifications deduplicate all billing recipients', async () => {
  const extra = tag + '-billing@example.test'
  await sql`update openstead.billing_accounts set additional_emails=${[extra, recipient]} where organization_id=${org}`
  const event = {
    id: 'evt_' + tag,
    type: 'invoice.payment_failed',
    data: { object: { customer: 'cus_' + tag } },
  } as unknown as Stripe.Event
  await queueBillingNotification(event)
  await queueBillingNotification(event)
  const messages =
    await sql`select recipient,subject from openstead.account_mail where dedup_key like ${'stripe:evt_' + tag + ':%'}`
  assert.equal(messages.length, 2)
  assert.ok(messages.every((m) => m.subject === 'Openstead invoice payment failed'))
  await runMailDelivery(undefined, [recipient, tag + '-billing@example.test'])
  const [pending] =
    await sql`select count(*)::int as n from openstead.account_mail where dedup_key like ${'stripe:evt_' + tag + ':%'} and sent_at is null`
  assert.equal(pending.n, 0)
})

test('production rejects stale samples and warning emails deduplicate', async () => {
  const mode = config.NODE_ENV
  try {
    config.NODE_ENV = 'production'
    await assert.rejects(
      () => quotaState(ref, 'DATABASE_SIZE'),
      (e: unknown) => (e as { status?: number }).status === 503
    )
    await sql`insert into openstead.quota_samples(project_ref,metric,quantity,period_start) values(${ref},'DATABASE_SIZE',600000000,${quotaPeriod()})`
    assert.equal((await quotaState(ref, 'DATABASE_SIZE')).quantity, 600000000)
    await sql`update openstead.quota_samples set sampled_at=now()-interval '10 minutes' where project_ref=${ref}`
    await assert.rejects(
      () => quotaState(ref, 'DATABASE_SIZE'),
      (e: unknown) => (e as { status?: number }).status === 503
    )
  } finally {
    config.NODE_ENV = mode
  }
  await sql`update openstead.billing_accounts set plan='free' where organization_id=${org}`
  await notifyQuotaProject(ref)
  await notifyQuotaProject(ref)
  const messages =
    await sql`select dedup_key from openstead.account_mail where recipient=${recipient} and subject='Openstead usage notification'`
  assert.ok(messages.length >= 2)
  assert.equal(new Set(messages.map((m) => m.dedup_key)).size, messages.length)
})
