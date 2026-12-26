import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { readDurableAuthLogs } from './project-auth-log-store.ts'
import { projectServiceHealthBuckets, reportServiceEvents } from './project-service-logs.ts'
import { readFunctionLogRows } from './project-edge-telemetry.ts'
import { runReportQuery, type ReportEvent } from './report-query-engine.ts'
export const projectReportAnalytics = new Hono<Env>()
const date = z
  .string()
  .transform((v) => (/Z$|[+-]\d\d:\d\d$/.test(v) ? v : v + 'Z'))
  .pipe(z.string().datetime({ offset: true }))
const schema = z
  .object({ sql: z.string().max(20000), iso_timestamp_start: date, iso_timestamp_end: date })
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
    for (const row of readFunctionLogRows(p.ref, start, end).rows) {
      const bucket = Math.floor(row.timestamp / 1000 / bucketMs) * bucketMs
      const service = row.log_type === 'edge function' ? 'function_edge_logs' : 'function_logs'
      add(bucket, service, row.level, 1)
    }
    return c.json({
      result: [...buckets]
        .sort(([a], [b]) => a - b)
        .map(([timestamp, counts]) => ({ timestamp: new Date(timestamp).toISOString(), ...counts })),
    })
  }
)

projectReportAnalytics.on(
  ['GET', 'POST'],
  '/platform/projects/:ref/analytics/endpoints/logs.all',
  authenticate,
  async (c, next) => {
    const input = c.req.method === 'GET' ? c.req.query() : await c.req.json()
    if (/\bpg_upgrade_logs\b/i.test(input.sql ?? '')) return next()
    const q = schema.parse(input),
      p = await projectAccess(c.get('account').id, c.req.param('ref')!, false)
    if (p.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    const events: ReportEvent[] = []
    const start = Date.parse(q.iso_timestamp_start),
      end = Date.parse(q.iso_timestamp_end)
    if (/\bauth_logs\b/i.test(q.sql)) {
      const rows = readDurableAuthLogs(p.ref, {
        start: q.iso_timestamp_start,
        end: q.iso_timestamp_end,
        kind: 'list',
        limit: 10001,
        filters: {},
      })
      if (rows.length > 10000)
        throw new HTTPException(422, { message: 'Narrow the report time range.' })
      for (const row of rows) {
        if (!('log_attributes' in row)) continue
        const a = row.log_attributes
        events.push({
          id: row.id,
          timestamp: row.timestamp,
          source: 'auth_logs',
          metadata: [],
          event_message: JSON.stringify({
            ...a,
            auth_event: {
              action: a['auth_event.action'],
              actor_id: a['auth_event.actor_id'],
              traits: { provider: a['auth_event.traits.provider'] },
            },
          }),
        })
      }
    }
    if (
      /\b(?:edge_logs|storage_logs|postgres_logs|realtime_logs|etl_replication_logs)\b/i.test(q.sql)
    )
      for (const row of reportServiceEvents(p.ref, start, end)) {
        const m = JSON.parse(String(row.metadata)),
          path = String(m.pathname ?? '').replace(`/project/${p.ref}`, '')
        events.push({
          id: String(row.id),
          timestamp: Number(row.timestamp),
          source:
            row.log_type === 'edge'
              ? 'edge_logs'
              : row.log_type === 'pipelines'
                ? 'etl_replication_logs'
                : String(row.log_type) + '_logs',
          event_message: String(row.event_message),
          metadata: [
            {
              ...m,
              identifier: p.ref,
              request: [
                {
                  path,
                  method: m.method,
                  search: m.search ?? '',
                  headers: [{ content_length: m.request_bytes ?? null }],
                  cf: [{ country: m.country ?? null }],
                },
              ],
              response: [
                {
                  status_code: m.status,
                  origin_time: m.duration_ms,
                  headers: [
                    {
                      content_length: m.response_bytes ?? null,
                      cf_cache_status: m.cache_status ?? null,
                      x_sb_error_code: m.error_code ?? null,
                    },
                  ],
                },
              ],
            },
          ],
        })
      }
    if (/\bfunction_(?:edge_)?logs\b/i.test(q.sql))
      for (const r of readFunctionLogRows(p.ref, start, end).rows)
        events.push({
          id: r.id,
          timestamp: r.timestamp,
          source: r.log_type === 'edge function' ? 'function_edge_logs' : 'function_logs',
          event_message: r.event_message,
          metadata: [
            {
              ...r.metadata,
              request: [{ method: r.method, path: r.pathname }],
              response: [{ status_code: r.status, headers: [{}] }],
            },
          ],
        })
    try {
      return c.json({ result: await runReportQuery(q.sql, events) })
    } catch (error) {
      throw new HTTPException(400, {
        message: error instanceof Error ? error.message : 'Report query failed.',
      })
    }
  }
)
