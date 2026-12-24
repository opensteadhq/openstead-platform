import assert from 'node:assert/strict'
import { writeFile, appendFile, mkdir, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { sql } from '../src/database.ts'
import { config } from '../src/config.ts'
import {
  usageRoot,
  ingestPipelineJournal,
  deliverPipelineUsage,
  samplePipelineHours,
} from '../src/project-pipeline-metering.ts'
assert.notEqual(config.NODE_ENV, 'production', 'Use only a disposable local organization.')
const ref = 'ed8e9bc6f07a67cc376c',
  id = randomUUID().replaceAll('-', '').slice(0, 24),
  event = randomUUID()
const [p] = await sql`select organization_id from openstead.projects where ref=${ref}`
const fixture = { id, project_ref: ref, organization_id: p.organization_id },
  path = join(usageRoot, id + '.jsonl')
const saved = {
  key: process.env.STRIPE_SECRET_KEY,
  meter: process.env.OPENSTEAD_ETL_COPY_BYTES_METER,
}
try {
  await mkdir(usageRoot, { recursive: true, mode: 0o700 })
  const line = JSON.stringify({
    id: event,
    timestamp_ms: Date.now(),
    destination_type: 'clickhouse',
    processing_type: 'table_copy',
    bytes_sent: 123,
  })
  await writeFile(path, line.slice(0, 30), { mode: 0o600 })
  await ingestPipelineJournal(fixture)
  assert.equal(
    (
      await sql`select count(*)::int as total from openstead.pipeline_usage_events where pipeline_id=${id}`
    )[0].total,
    0
  )
  await appendFile(path, line.slice(30) + '\n')
  await ingestPipelineJournal(fixture)
  await ingestPipelineJournal(fixture)
  assert.equal(
    (
      await sql`select sum(quantity)::int as total from openstead.pipeline_usage_events where pipeline_id=${id}`
    )[0].total,
    123
  )
  // Deliberate replay retains the journal ID and cannot create another charge.
  await appendFile(path, line + '\n')
  await ingestPipelineJournal(fixture)
  assert.equal(
    (
      await sql`select count(*)::int as total from openstead.pipeline_usage_events where pipeline_id=${id}`
    )[0].total,
    1
  )
  const started = Date.now() - 20000
  const finished = started + 10000
  const state = async () =>
    JSON.stringify({
      StartedAt: new Date(started).toISOString(),
      FinishedAt: new Date(finished).toISOString(),
      Running: false,
    })
  await Promise.all([samplePipelineHours(fixture, state), samplePipelineHours(fixture, state)])
  assert.equal(
    (
      await sql`select sum(quantity)::int as total from openstead.pipeline_usage_events where pipeline_id=${id} and metric='PIPELINES_PIPELINE'`
    )[0].total,
    10
  )
  const later = async () =>
    JSON.stringify({
      StartedAt: new Date(started).toISOString(),
      FinishedAt: new Date(finished + 5000).toISOString(),
      Running: false,
    })
  await samplePipelineHours(fixture, later)
  assert.equal(
    (
      await sql`select sum(quantity)::int as total from openstead.pipeline_usage_events where pipeline_id=${id} and metric='PIPELINES_PIPELINE'`
    )[0].total,
    15
  )
  console.log(
    'PASS concurrent runtime sampling, stopped-state accounting and interval deduplication'
  )
  const [disposableOrg] =
    await sql`insert into openstead.organizations(slug,name,billing_email) values(${'f070-meter-' + id},'Disposable meter organization','test@example.invalid') returning id`
  const retainedEvent = randomUUID()
  try {
    await sql`insert into openstead.pipeline_billing_accounts values(${disposableOrg.id},'cus_disposable_retention',false)`
    await sql`insert into openstead.pipeline_usage_events(id,organization_id,project_ref,pipeline_id,metric,quantity,occurred_at) values(${retainedEvent},${disposableOrg.id},'disposable',${id},'PIPELINES_PIPELINE',1,now())`
    await sql`delete from openstead.organizations where id=${disposableOrg.id}`
    assert.equal(
      (
        await sql`select organization_id from openstead.pipeline_usage_events where id=${retainedEvent}`
      )[0].organization_id,
      null
    )
    assert.equal(
      (
        await sql`select count(*)::int as total from openstead.pipeline_billing_accounts where organization_id=${disposableOrg.id}`
      )[0].total,
      0
    )
  } finally {
    await sql`delete from openstead.pipeline_usage_events where id=${retainedEvent}`
    await sql`delete from openstead.organizations where id=${disposableOrg.id}`
  }
  console.log(
    'PASS organization deletion preserves accounting evidence and removes billing configuration'
  )
  const existing =
    await sql`select 1 from openstead.pipeline_billing_accounts where organization_id=${p.organization_id}`
  assert.equal(
    existing.length,
    0,
    'Disposable organization already has billing configuration; do not overwrite it'
  )
  await sql`insert into openstead.pipeline_billing_accounts values(${p.organization_id},'cus_disposable_f070',true)`
  process.env.STRIPE_SECRET_KEY = 'sk_test_disposable'
  process.env.OPENSTEAD_ETL_COPY_BYTES_METER = 'f070_copy'
  await sql`update openstead.pipeline_usage_events set billing_customer='cus_disposable_f070',billing_meter='f070_copy' where id=${event}`
  let request
  const rejected = async (url, options) => {
    request = { url, headers: options.headers, body: String(options.body) }
    return new Response('', { status: 503 })
  }
  await deliverPipelineUsage(rejected)
  assert.equal(
    (await sql`select delivered_at from openstead.pipeline_usage_events where id=${event}`)[0]
      .delivered_at,
    null
  )
  await sql`update openstead.pipeline_usage_events set next_attempt=now() where id=${event}`
  const expected = request
  await deliverPipelineUsage(async (url, options) => {
    assert.deepEqual({ url, headers: options.headers, body: String(options.body) }, expected)
    return Response.json({ identifier: event })
  })
  assert(
    (await sql`select delivered_at from openstead.pipeline_usage_events where id=${event}`)[0]
      .delivered_at
  )
  let repeated = false
  await deliverPipelineUsage(async () => {
    repeated = true
    return Response.json({})
  })
  assert(!repeated)
  const expired = randomUUID()
  await sql`insert into openstead.pipeline_usage_events(id,organization_id,project_ref,pipeline_id,metric,quantity,occurred_at,billing_customer,billing_meter) values(${expired},${p.organization_id},${ref},${id},'PIPELINES_COPY_BACKFILL_DATA',1,now()-interval '24 hours','cus_disposable_f070','f070_copy')`
  await deliverPipelineUsage(async () => {
    throw new Error('Expired delivery must never reach the provider.')
  })
  const [held] =
    await sql`select delivered_at,last_error,attempts from openstead.pipeline_usage_events where id=${expired}`
  assert.equal(held.delivered_at, null)
  assert.equal(held.attempts, 0)
  assert.match(held.last_error, /operator reconciliation/)
  console.log('PASS expired usage is retained for reconciliation without unsafe provider retries')
  console.log(
    'PASS partial records, durable cursor, replay deduplication, provider failure/retry identity and delivered-event exclusion'
  )
} finally {
  await sql`delete from openstead.pipeline_usage_events where pipeline_id=${id}`
  await sql`delete from openstead.pipeline_usage_cursors where pipeline_id=${id}`
  await sql`delete from openstead.pipeline_hour_cursors where pipeline_id=${id}`
  await sql`delete from openstead.pipeline_billing_accounts where organization_id=${p.organization_id} and stripe_customer_id='cus_disposable_f070'`
  await rm(path, { force: true })
  await sql.end()
  if (saved.key === undefined) delete process.env.STRIPE_SECRET_KEY
  else process.env.STRIPE_SECRET_KEY = saved.key
  if (saved.meter === undefined) delete process.env.OPENSTEAD_ETL_COPY_BYTES_METER
  else process.env.OPENSTEAD_ETL_COPY_BYTES_METER = saved.meter
}
