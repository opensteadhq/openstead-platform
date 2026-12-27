import { runtimeProjectScope } from './runtime-project-scope.ts'
import { createHash } from 'node:crypto'
import { open, stat, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { z } from 'zod'
import { sql } from './database.ts'
import { docker } from './project-runtime.ts'
import { config } from './config.ts'
export const usageRoot = resolve(process.env.OPENSTEAD_ETL_USAGE_DIR ?? '.data/pipeline-usage')
export const usageRecord = z
  .object({
    id: z.string().uuid(),
    timestamp_ms: z.number().int().nonnegative(),
    destination_type: z.enum(['clickhouse', 'bigquery', 'ducklake', 'snowflake']),
    processing_type: z.enum(['table_copy', 'streaming']),
    bytes_sent: z.number().int().positive().safe(),
  })
  .strict()
export const usageMetrics = {
  table_copy: 'PIPELINES_COPY_BACKFILL_DATA',
  streaming: 'PIPELINES_REPLICATED_DATA',
  seconds: 'PIPELINES_PIPELINE',
} as const
export const pipelineRates = () =>
  z
    .object({
      hour: z.coerce.number().nonnegative().finite(),
      copy: z.coerce.number().nonnegative().finite(),
      stream: z.coerce.number().nonnegative().finite(),
    })
    .parse({
      hour: process.env.OPENSTEAD_ETL_HOURLY_USD,
      copy: process.env.OPENSTEAD_ETL_COPY_GB_USD,
      stream: process.env.OPENSTEAD_ETL_STREAM_GB_USD,
    })
async function billingSnapshot(organization: number | string, metric: string) {
  if (config.NODE_ENV !== 'production') return { customer: null, meter: null }
  const [account] =
    await sql`select stripe_customer_id from openstead.pipeline_billing_accounts where organization_id=${organization} and enabled`
  return {
    customer: account?.stripe_customer_id ?? null,
    meter: process.env[names[metric]] ?? null,
  }
}
export async function ingestPipelineJournal(p: {
  id: string
  project_ref: string
  organization_id: number | string
}) {
  await mkdir(usageRoot, { recursive: true, mode: 0o700 })
  const path = resolve(usageRoot, p.id + '.jsonl')
  const info = await stat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null
    throw e
  })
  if (!info) return
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${p.id},710071))`
    const [cursor] =
      await tx`select byte_offset from openstead.pipeline_usage_cursors where pipeline_id=${p.id} for update`
    let offset = Number(cursor?.byte_offset ?? 0)
    if (info.size < offset) throw new Error('Usage journal was truncated; accounting is blocked.')
    const file = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(Math.min(info.size - offset, 1048576))
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
      const end = buffer.subarray(0, bytesRead).lastIndexOf(10)
      if (end < 0) {
        if (bytesRead === 1048576) throw new Error('Usage journal record exceeds its limit.')
        return
      }
      for (const line of buffer.subarray(0, end).toString().split('\n')) {
        const record = usageRecord.parse(JSON.parse(line))
        if (record.timestamp_ms > Date.now() + 300000)
          throw new Error('Usage timestamp is in the future.')
        const bill = await billingSnapshot(p.organization_id, usageMetrics[record.processing_type])
        await tx`insert into openstead.pipeline_usage_events(id,organization_id,project_ref,pipeline_id,metric,quantity,occurred_at,billing_customer,billing_meter) values(${record.id},${p.organization_id},${p.project_ref},${p.id},${usageMetrics[record.processing_type]},${record.bytes_sent},${new Date(record.timestamp_ms)},${bill.customer},${bill.meter}) on conflict(id) do nothing`
      }
      offset += end + 1
      await tx`insert into openstead.pipeline_usage_cursors(pipeline_id,byte_offset) values(${p.id},${offset}) on conflict(pipeline_id) do update set byte_offset=excluded.byte_offset`
    } finally {
      await file.close()
    }
  })
}
export function billingEventId(pipeline: string, start: number, end: number) {
  return createHash('sha256').update(`${pipeline}:${start}:${end}`).digest('hex')
}
export async function samplePipelineHours(
  p: {
    id: string
    project_ref: string
    organization_id: number | string
  },
  inspect: typeof docker = docker
) {
  const state = await inspect(['inspect', '--format', '{{json .State}}', 'openstead-etl-' + p.id])
    .then(JSON.parse)
    .catch((error: Error) => {
      if (/No such (object|container)/i.test(error.message)) return null
      throw error
    })
  if (!state) return
  const start = Date.parse(state.StartedAt),
    end = state.Running ? Date.now() : Date.parse(state.FinishedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${p.id},710071))`
    const [cursor] =
      await tx`select instance_start,sampled_ms from openstead.pipeline_hour_cursors where pipeline_id=${p.id} for update`
    const from =
      cursor && Number(cursor.instance_start) === start ? Number(cursor.sampled_ms) : start
    const seconds = Math.floor((end - from) / 1000)
    if (seconds <= 0) return
    const until = from + seconds * 1000
    const bill = await billingSnapshot(p.organization_id, 'PIPELINES_PIPELINE')
    await tx`insert into openstead.pipeline_usage_events(id,organization_id,project_ref,pipeline_id,metric,quantity,occurred_at,billing_customer,billing_meter) values(${billingEventId(p.id, from, until)},${p.organization_id},${p.project_ref},${p.id},'PIPELINES_PIPELINE',${seconds},${new Date(until)},${bill.customer},${bill.meter}) on conflict(id) do nothing`
    await tx`insert into openstead.pipeline_hour_cursors(pipeline_id,instance_start,sampled_ms) values(${p.id},${start},${until}) on conflict(pipeline_id) do update set instance_start=excluded.instance_start,sampled_ms=excluded.sampled_ms`
  })
}
const names: Record<string, string> = {
  PIPELINES_PIPELINE: 'OPENSTEAD_ETL_SECONDS_METER',
  PIPELINES_COPY_BACKFILL_DATA: 'OPENSTEAD_ETL_COPY_BYTES_METER',
  PIPELINES_REPLICATED_DATA: 'OPENSTEAD_ETL_STREAM_BYTES_METER',
}
export async function deliverPipelineUsage(fetcher: typeof fetch = fetch) {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) return
  const lock = await sql.reserve()
  try {
    const [held] = await lock`select pg_try_advisory_lock(710072) as held`
    if (!held.held) return
    await sql`update openstead.pipeline_usage_events set last_error='Usage requires operator reconciliation after the delivery window.' where billing_customer is not null and delivered_at is null and occurred_at<=now()-interval '23 hours' and last_error is distinct from 'Usage requires operator reconciliation after the delivery window.'`
    const events =
      await sql`select e.* from openstead.pipeline_usage_events e where ${runtimeProjectScope('e.project_ref')} and e.billing_customer is not null and e.billing_meter is not null and e.delivered_at is null and e.next_attempt<=now() and e.occurred_at>now()-interval '23 hours' order by e.occurred_at limit 100`
    for (const e of events) {
      const name = e.billing_meter
      if (!name) continue
      const body = new URLSearchParams({
        event_name: name,
        identifier: e.id,
        timestamp: String(Math.floor(new Date(e.occurred_at).getTime() / 1000)),
        'payload[stripe_customer_id]': e.billing_customer,
        'payload[value]': String(e.quantity),
      })
      try {
        const r = await fetcher('https://api.stripe.com/v1/billing/meter_events', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${key}`,
            'Stripe-Version': '2024-06-20',
            'Content-Type': 'application/x-www-form-urlencoded',
            'Idempotency-Key': 'etl-' + e.id,
          },
          body,
          signal: AbortSignal.timeout(10000),
          redirect: 'error',
        })
        if (!r.ok) throw new Error('Billing provider rejected usage')
        await sql`update openstead.pipeline_usage_events set delivered_at=now(),last_error=null where id=${e.id}`
      } catch {
        await sql`update openstead.pipeline_usage_events set attempts=attempts+1,next_attempt=now()+interval '1 minute'*least(60,power(2,least(attempts,6))),last_error='Billing delivery failed; retry pending.' where id=${e.id}`
      }
    }
  } finally {
    await lock`select pg_advisory_unlock_all()`
    lock.release()
  }
}
let running = false
export async function runPipelineMetering() {
  if (running) return
  running = true
  try {
    const pipelines =
      await sql`select t.id,t.project_ref,p.organization_id from openstead.pipelines t join openstead.projects p on p.ref=t.project_ref where ${runtimeProjectScope('p.ref')}`
    for (const p of pipelines) {
      try {
        await ingestPipelineJournal(p as any)
        await samplePipelineHours(p as any)
      } catch {
        console.error('Pipeline usage import failed', p.id)
      }
    }
    await deliverPipelineUsage()
  } finally {
    running = false
  }
}
export function productionPipelineReady() {
  try {
    pipelineRates()
    return (
      process.env.OPENSTEAD_ETL_PRODUCTION_ENABLED === 'true' &&
      Boolean(
        process.env.OPENSTEAD_ETL_ALL_IMAGE &&
        process.env.STRIPE_SECRET_KEY &&
        Object.values(names).every((n) => process.env[n])
      )
    )
  } catch {
    return false
  }
}
