import { matchesLogFilters } from './log-filter.ts'
import { edgeEventStore } from './project-edge-event-store.ts'
import { edgeLogCollectionFailed } from './project-edge-log-collector.ts'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { sql } from './database.ts'
const directory = resolve(process.env.OPENSTEAD_EDGE_LOG_DIR ?? '.data/edge-logs')
const stores = new Map<string, DatabaseSync>()
function store(ref: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  let db = stores.get(ref)
  if (!db) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    db = new DatabaseSync(resolve(directory, ref + '.sqlite'))
    db.exec(`pragma journal_mode=WAL; pragma synchronous=FULL; pragma busy_timeout=5000;
      create table if not exists invocations(id text primary key,function_id text not null,timestamp integer not null,method text not null,status integer not null,duration real not null,path text not null default '');
      create index if not exists invocation_function_time on invocations(function_id,timestamp);`)
    if (
      !db
        .prepare('pragma table_info(invocations)')
        .all()
        .some((column) => column.name === 'path')
    )
      db.exec("alter table invocations add column path text not null default ''")
    stores.set(ref, db)
  }
  return db
}
export function recordEdgeInvocation(
  ref: string,
  functionId: string,
  method: string,
  status: number,
  duration: number,
  path = ''
) {
  const db = store(ref)
  db.prepare(
    'insert into invocations(id,function_id,timestamp,method,status,duration,path) values(?,?,?,?,?,?,?)'
  ).run(randomUUID(), functionId, Date.now(), method, status, duration, path.slice(0, 2048))
  db.prepare('delete from invocations where timestamp<?').run(Date.now() - 7 * 86400000)
}
export const projectEdgeTelemetry = new Hono<Env>()
projectEdgeTelemetry.get(
  '/platform/projects/:ref/analytics/endpoints/functions.combined-stats',
  authenticate,
  async (c) => {
    const p = await projectAccess(c.get('account').id, c.req.param('ref'))
    if (p.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    const q = z
      .object({ function_id: z.string().uuid(), interval: z.enum(['15min', '1hr', '3hr', '1day']) })
      .parse(c.req.query())
    const [f] =
      await sql`select id from openstead.edge_functions where project_ref=${p.ref} and id=${q.function_id}`
    if (!f) throw new HTTPException(404, { message: 'Function not found.' })
    const ranges = { '15min': 900000, '1hr': 3600000, '3hr': 10800000, '1day': 86400000 }
    const width = ranges[q.interval] / 60
    const rows = store(p.ref)
      .prepare(`select cast(timestamp/? as integer)*? as timestamp,count(*) as requests_count,
    sum(status between 200 and 299) as success_count,sum(status between 300 and 399) as redirect_count,
    sum(status between 400 and 499) as client_err_count,sum(status>=500) as server_err_count,
    avg(duration) as avg_execution_time,max(duration) as max_execution_time
    from invocations where function_id=? and timestamp>=? group by 1 order by 1`)
      .all(width, width, q.function_id, Date.now() - ranges[q.interval])
    const runtime = edgeEventStore(p.ref)
      .db.prepare(`select cast(timestamp/? as integer)*? as timestamp,
      count(*) as log_count,sum(level='info') as log_info_count,sum(level='warning') as log_warn_count,sum(level='error') as log_error_count,
      avg(cpu) as avg_cpu_time_used,max(cpu) as max_cpu_time_used,avg(memory)/1048576.0 as avg_memory_used,
      avg(heap)/1048576.0 as avg_heap_memory_used,avg(external)/1048576.0 as avg_external_memory_used
      from events where function_id=? and timestamp>=? group by 1`)
      .all(width, width, q.function_id, Date.now() - ranges[q.interval])
    const buckets = new Map(rows.map((row) => [Number(row.timestamp), row]))
    for (const row of runtime)
      buckets.set(Number(row.timestamp), { ...buckets.get(Number(row.timestamp)), ...row })
    return c.json({
      result: [...buckets.values()]
        .sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
        .map((row) => ({ ...row, timestamp: new Date(Number(row.timestamp)).toISOString() })),
      error: null,
    })
  }
)

export function functionHealthBuckets(ref: string, start: number, end: number, bucketMs: number) {
  reportFunctionSource(ref, start, end)
  const invocations = store(ref).prepare(
    "select cast(timestamp / ? as integer) * ? as bucket, 'function_edge_logs' as service, case when status >= 500 then 'error' when status >= 400 then 'warning' else 'success' end as level, count(*) as count from invocations where timestamp >= ? and timestamp < ? group by bucket, level"
  ).all(bucketMs, bucketMs, start, end)
  const events = edgeEventStore(ref).db.prepare(
    "select cast(timestamp / ? as integer) * ? as bucket, 'function_logs' as service, level, count(*) as count from events where timestamp >= ? and timestamp < ? group by bucket, level"
  ).all(bucketMs, bucketMs, start, end)
  return [...invocations, ...events]
}
export function reportFunctionSource(ref: string, start: number, end: number) {
  if (edgeLogCollectionFailed(ref))
    throw new HTTPException(503, { message: 'Function log collection is unavailable and will retry.' })
  store(ref)
  edgeEventStore(ref)
  return {
    path: resolve(directory, ref + '.sqlite'),
    eventPath: resolve(directory, ref + '-events.sqlite'),
    start,
    end,
  }
}
export function readFunctionLogRows(ref: string, start: number, end: number, functionId?: string) {
  if (edgeLogCollectionFailed(ref))
    throw new HTTPException(503, {
      message: 'Function log collection is unavailable and will retry.',
    })
  const invocationRows = store(ref)
    .prepare(
      'select * from invocations where (? is null or function_id=?) and timestamp>=? and timestamp<? order by timestamp desc,id desc limit 10001'
    )
    .all(functionId ?? null, functionId ?? null, start, end)
  const eventRows = edgeEventStore(ref)
    .db.prepare(
      'select * from events where (? is null or function_id=?) and timestamp>=? and timestamp<? order by timestamp desc,id desc limit 10001'
    )
    .all(functionId ?? null, functionId ?? null, start, end)
  if (invocationRows.length > 10000 || eventRows.length > 10000)
    throw new HTTPException(422, {
      message: 'Narrow the time range to inspect these function logs.',
    })
  const rows = [
    ...invocationRows.map((r) => ({
      id: String(r.id),
      timestamp: Number(r.timestamp) * 1000,
      log_type: 'edge function',
      status: Number(r.status),
      method: String(r.method),
      pathname: String(r.path || ''),
      level: Number(r.status) >= 500 ? 'error' : Number(r.status) >= 400 ? 'warning' : 'success',
      event_message: String(r.method) + ' ' + String(r.status),
      log_count: 0,
      logs: [],
      metadata: { function_id: String(r.function_id), execution_time_ms: r.duration },
    })),
    ...eventRows.map((r) => ({
      id: String(r.id),
      timestamp: Number(r.timestamp) * 1000,
      log_type: 'edge function runtime',
      status: null,
      method: null,
      pathname: null,
      level: ['error', 'warning'].includes(String(r.level)) ? String(r.level) : 'success',
      event_message: String(r.message),
      log_count: null,
      logs: null,
      metadata: {
        function_id: String(r.function_id),
        execution_id: r.execution_id,
        event_type: r.kind,
        cpu_time_used: r.cpu,
        memory_used: r.memory,
      },
    })),
  ]
  return { rows, invocationRows }
}

const logQuery = z
  .object({
    function_id: z.string().uuid().optional(),
    start: z.string().datetime(),
    end: z.string().datetime(),
    kind: z.enum(['list', 'facets', 'inspect', 'stats', 'chart']).default('list'),
    limit: z.number().int().min(1).max(1000).default(50),
    id: z
      .string()
      .regex(/^[a-f0-9-]{1,64}$/)
      .optional(),
    before: z.object({ timestamp: z.number().finite(), id: z.string().max(64) }).optional(),
    filters: z
      .array(
        z.object({
          column: z.enum(['level', 'log_type', 'method', 'status', 'pathname', 'event_message']),
          operator: z.enum(['eq', 'in', 'neq', 'ilike', 'not.ilike']),
          value: z.string().max(1000),
        })
      )
      .max(30)
      .default([]),
  })
  .strict()
  .refine(
    (q) =>
      Date.parse(q.start) <= Date.parse(q.end) &&
      Date.parse(q.end) - Date.parse(q.start) <= 7 * 86400000,
    'Select a range of up to seven days.'
  )
projectEdgeTelemetry.post('/platform/projects/:ref/functions/logs', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  const q = logQuery.parse(await c.req.json())
  const functionId =
    q.function_id ??
    (q.id
      ? String(
          edgeEventStore(p.ref).db.prepare('select function_id from events where id=?').get(q.id)
            ?.function_id ??
            store(p.ref).prepare('select function_id from invocations where id=?').get(q.id)
              ?.function_id ??
            ''
        )
      : '')
  if (!functionId) {
    if (q.id) return c.json({ result: [], error: null })
    throw new HTTPException(400, { message: 'Select a function to view its logs.' })
  }
  const [f] =
    await sql`select id from openstead.edge_functions where project_ref=${p.ref} and id=${functionId}`
  if (!f) throw new HTTPException(404, { message: 'Function not found.' })
  if (edgeLogCollectionFailed(p.ref))
    throw new HTTPException(503, {
      message: 'Function log collection is unavailable and will retry.',
    })
  const start = Date.parse(q.start),
    end = Date.parse(q.end)
  const { rows, invocationRows } = readFunctionLogRows(p.ref, start, end, functionId)
  const filtered = rows.filter((row) => matchesLogFilters(row, q.filters))
  if (q.kind === 'stats')
    return c.json({
      result: [
        {
          function_id: functionId,
          requests_count: invocationRows.length,
          server_err_count: invocationRows.filter((row) => Number(row.status) >= 500).length,
        },
      ],
      error: null,
    })
  if (q.kind === 'chart') {
    const width =
      end - start >= 48 * 3600000 ? 86400000 : end - start > 12 * 3600000 ? 3600000 : 60000
    const buckets = new Map<
      number,
      { time_bucket: number; success: number; warning: number; error: number }
    >()
    for (const row of filtered) {
      const bucket = Math.floor(row.timestamp / 1000 / width) * width * 1000
      const value = buckets.get(bucket) ?? { time_bucket: bucket, success: 0, warning: 0, error: 0 }
      if (row.level === 'error') value.error++
      else if (row.level === 'warning') value.warning++
      else value.success++
      buckets.set(bucket, value)
    }
    return c.json({
      result: [...buckets.values()].sort((a, b) => a.time_bucket - b.time_bucket),
      error: null,
    })
  }
  if (q.kind === 'facets') {
    const result = [{ facet: 'total', value: 'all', count: filtered.length }]
    for (const column of ['log_type', 'level', 'method', 'status', 'pathname'] as const) {
      const counts = new Map<string, number>()
      for (const row of filtered) {
        if (row[column] !== null) {
          const value = String(row[column])
          counts.set(value, (counts.get(value) ?? 0) + 1)
        }
      }
      for (const [value, count] of counts) result.push({ facet: column, value, count })
    }
    return c.json({ result, error: null })
  }
  return c.json({
    result: filtered
      .filter(
        (row) =>
          (!q.id || row.id === q.id) &&
          (!q.before ||
            row.timestamp < q.before.timestamp ||
            (row.timestamp === q.before.timestamp && row.id < q.before.id))
      )
      .sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id))
      .slice(0, q.limit),
    error: null,
  })
})

projectEdgeTelemetry.get('/platform/projects/:ref/functions/stats', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  const ids = z
    .array(z.string().uuid())
    .min(1)
    .max(200)
    .parse((c.req.query('function_ids') ?? '').split(','))
  const available = await sql<
    { id: string }[]
  >`select id from openstead.edge_functions where project_ref=${p.ref} and id in ${sql(ids)}`
  const statement = store(p.ref).prepare(
    'select count(*) as requests_count,coalesce(sum(status>=500),0) as server_err_count from invocations where function_id=? and timestamp>=?'
  )
  return c.json({
    result: available.map((f) => ({
      function_id: f.id,
      ...statement.get(f.id, Date.now() - 3600000),
    })),
    error: null,
  })
})
