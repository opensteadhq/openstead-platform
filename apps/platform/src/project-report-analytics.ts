import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { reportAuthSource } from './project-auth-log-store.ts'
import { projectServiceHealthBuckets, reportServiceSource } from './project-service-logs.ts'
import { functionHealthBuckets, reportFunctionSource } from './project-edge-telemetry.ts'
import { runReportQuery } from './report-query-engine.ts'
export const projectReportAnalytics = new Hono<Env>()
const date = z
  .string()
  .transform((v) => (/Z$|[+-]\d\d:\d\d$/.test(v) ? v : v + 'Z'))
  .pipe(z.string().datetime({ offset: true }))
export const reportQuerySchema = z
  .object({
    sql: z.string().max(20000),
    iso_timestamp_start: date,
    iso_timestamp_end: z.preprocess(
      (value) => (value === '' || value === undefined ? new Date().toISOString() : value),
      date
    ),
  })
  .refine(
    (q) =>
      Date.parse(q.iso_timestamp_end) >= Date.parse(q.iso_timestamp_start) &&
      Date.parse(q.iso_timestamp_end) - Date.parse(q.iso_timestamp_start) <= 7 * 86400000,
    'Select up to seven days.'
  )
const healthBuckets = { minute: 60_000, hour: 3_600_000, day: 86_400_000 } as const
projectReportAnalytics.get(
  '/platform/projects/:ref/analytics/endpoints/service-health',
  authenticate,
  async (c) => {
    const p = await projectAccess(c.get('account').id, c.req.param('ref'))
    if (p.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    const q = z
      .object({
        iso_timestamp_start: date,
        iso_timestamp_end: date,
        granularity: z.enum(['minute', 'hour', 'day']),
      })
      .parse(c.req.query())
    const start = Date.parse(q.iso_timestamp_start)
    const end = Date.parse(q.iso_timestamp_end)
    if (end < start || end - start > 7 * 86_400_000)
      throw new HTTPException(400, { message: 'Select up to seven days.' })
    const bucketMs = healthBuckets[q.granularity]
    type Counters = { ok: number; warning: number; error: number; total: number }
    const buckets = new Map<number, Record<string, Counters>>()
    function add(bucket: number, service: string, level: string, count: number) {
      const current = buckets.get(bucket) ?? {}
      const counters = (current[service] ??= { ok: 0, warning: 0, error: 0, total: 0 })
      counters[level === 'error' ? 'error' : level === 'warning' ? 'warning' : 'ok'] += count
      counters.total += count
      buckets.set(bucket, current)
    }
    for (const row of projectServiceHealthBuckets(p.ref, start, end, bucketMs)) {
      const service = row.service === 'pipelines' ? 'etl_replication' : row.service
      add(row.bucket / 1000, service + '_logs', row.level, row.count)
    }
    for (const row of functionHealthBuckets(p.ref, start, end, bucketMs))
      add(Number(row.bucket), String(row.service), String(row.level), Number(row.count))
    return c.json({
      result: [...buckets]
        .sort(([a], [b]) => a - b)
        .map(([timestamp, counts]) => ({ timestamp: new Date(timestamp).toISOString(), ...counts })),
    })
  }
)

projectReportAnalytics.on(
  ['GET', 'POST'],
  ['/platform/projects/:ref/analytics/endpoints/logs.all', '/platform/projects/:ref/analytics/endpoints/logs.all.otel'],
  authenticate,
  async (c, next) => {
    const input = c.req.method === 'GET' ? c.req.query() : await c.req.json()
    if (/\bpg_upgrade_logs\b/i.test(input.sql ?? '')) return next()
    const q = reportQuerySchema.parse(input),
      p = await projectAccess(c.get('account').id, c.req.param('ref')!, false)
    if (p.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    const start = Date.parse(q.iso_timestamp_start),
      end = Date.parse(q.iso_timestamp_end)
    const authSource = /\bauth_logs\b/i.test(q.sql)
      ? reportAuthSource(p.ref, start, end)
      : undefined
    const serviceTypes = [
      'edge',
      'storage',
      'postgres',
      'postgrest',
      'supavisor',
      'realtime',
      'pipelines',
    ].filter((type) =>
      new RegExp('\\b' + (type === 'pipelines' ? 'etl_replication' : type) + '_logs\\b', 'i').test(
        q.sql
      )
    )
    const serviceSource = serviceTypes.length
      ? reportServiceSource(p.ref, start, end, serviceTypes)
      : undefined
    const functionSource = /\bfunction_(?:edge_)?logs\b/i.test(q.sql)
      ? reportFunctionSource(p.ref, start, end)
      : undefined
    try {
      return c.json({ result: await runReportQuery(q.sql, [], serviceSource, authSource, functionSource) })
    } catch (error) {
      throw new HTTPException(400, {
        message: error instanceof Error ? error.message : 'Report query failed.',
      })
    }
  }
)
