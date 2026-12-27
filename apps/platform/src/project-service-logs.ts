import { runtimeProjectScope } from './runtime-project-scope.ts'
import { recordProjectActivity } from './project-inactivity.ts'
import { openDestination, destinationSecrets } from './project-pipeline-config.ts'
import { matchesLogFilters } from './log-filter.ts'
import { readFunctionLogRows } from './project-edge-telemetry.ts'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, chmodSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import { Hono, type Context, type Next } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { openRuntimeSecrets, runtimeSettings } from './project-runtime.ts'
const sources = {
  db: 'postgres',
  rest: 'postgrest',
  storage: 'storage',
  realtime: 'realtime',
  pooler: 'supavisor',
  auth: 'auth',
} as const
export function serviceLogBatch(ref: string, time: number, id: string) {
  return store(ref)
    .prepare(
      'select id,timestamp,log_type,level,event_message,metadata from logs where timestamp>? or (timestamp=? and id>?) order by timestamp,id limit 100'
    )
    .all(time, time, id) as {
    id: string
    timestamp: number
    log_type: string
    level: string
    event_message: string
    metadata: string
  }[]
}
const stores = new Map<string, DatabaseSync>(),
  workers = new Map<
    string,
    { child: ChildProcess; done: Promise<void>; ref: string; redactions: string[] }
  >(),
  failures = new Set<string>()
function store(ref: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  let db = stores.get(ref)
  if (!db) {
    const directory = resolve(process.env.OPENSTEAD_SERVICE_LOG_DIR ?? '.data/service-logs')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const path = resolve(directory, ref + '.sqlite')
    db = new DatabaseSync(path)
    chmodSync(path, 0o600)
    db.exec(
      'pragma journal_mode=WAL;pragma synchronous=FULL;create table if not exists logs(id text primary key,timestamp integer not null,log_type text not null,level text not null,event_message text not null,metadata text not null);create index if not exists service_logs_time on logs(timestamp,id);create table if not exists cursors(container text primary key,timestamp text not null);'
    )
    stores.set(ref, db)
  }
  return db
}
export function parseServiceLog(
  container: string,
  line: string,
  logType: string,
  redactions: readonly string[] = []
) {
  const split = line.indexOf(' '),
    cursor = line.slice(0, split)
  if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(cursor) || !Number.isFinite(Date.parse(cursor)))
    return null
  let message = line
    .slice(split + 1)
    .slice(0, 65536)
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
  for (const secret of redactions.flatMap((value) => [value, ...value.split('\n')]))
    if (secret.length >= 8) message = message.split(secret).join('[REDACTED]')
  message = message
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+@/gi, '$1[REDACTED]@')
    .replace(/(Bearer\s+)[A-Za-z0-9_.-]+/gi, '$1[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]')
    .replace(/\bos_(?:secret|publishable)_[A-Za-z0-9_-]+\b/g, '[REDACTED]')
  const level = /\b(fatal|panic|error)\b/i.test(message)
    ? 'error'
    : /\bwarn(?:ing)?\b/i.test(message)
      ? 'warning'
      : 'success'
  return {
    id: createHash('sha256')
      .update(container + '\0' + line)
      .digest('hex'),
    timestamp: Date.parse(cursor) * 1000,
    log_type: logType,
    level,
    event_message: message,
    cursor,
  }
}
async function collect(ref: string, name: string, logType: string, redactions: string[]) {
  const { stdout } = await promisify(execFile)(
    'docker',
    ['--context', runtimeSettings.OPENSTEAD_DOCKER_CONTEXT, 'inspect', '--format', '{{.Id}}', name],
    { timeout: 5000, maxBuffer: 4096 }
  )
  const id = z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .parse(stdout.trim())
  if (workers.has(id)) {
    workers.get(id)!.redactions = redactions
    return id
  }
  const db = store(ref),
    cursor = String(
      db.prepare('select timestamp from cursors where container=?').get(id)?.timestamp ??
        new Date(Date.now() - 7 * 86400000).toISOString()
    )
  const child = spawn(
    'docker',
    [
      '--context',
      runtimeSettings.OPENSTEAD_DOCKER_CONTEXT,
      'logs',
      '--follow',
      '--timestamps',
      '--since',
      cursor,
      id,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let batch: NonNullable<ReturnType<typeof parseServiceLog>>[] = [],
    failed = false
  const flush = () => {
    if (!batch.length) return
    db.exec('begin immediate')
    try {
      const insert = db.prepare('insert or ignore into logs values(?,?,?,?,?,?)')
      for (const row of batch)
        insert.run(
          row.id,
          row.timestamp,
          row.log_type,
          row.level,
          row.event_message,
          JSON.stringify({
            container: name,
            ...(name.startsWith('openstead-etl-')
              ? { pipeline_id_v2: name.slice('openstead-etl-'.length) }
              : {}),
          })
        )
      const high = batch.reduce((a, b) => (a > b.cursor ? a : b.cursor), cursor)
      db.prepare(
        'insert into cursors values(?,?) on conflict(container) do update set timestamp=max(timestamp,excluded.timestamp)'
      ).run(id, high)
      db.prepare('delete from logs where timestamp<?').run((Date.now() - 7 * 86400000) * 1000)
      db.exec('commit')
      batch = []
      failures.delete(name)
    } catch {
      db.exec('rollback')
      failed = true
      failures.add(name)
      child.kill()
    }
  }
  const readers = [child.stdout!, child.stderr!].map((input) => {
    const reader = createInterface({ input, crlfDelay: Infinity })
    reader.on('line', (line) => {
      const row = parseServiceLog(id, line, logType, workers.get(id)?.redactions ?? redactions)
      if (row) batch.push(row)
      if (batch.length >= 100) flush()
    })
    return reader
  })
  const timer = setInterval(flush, 100)
  timer.unref()
  const done = new Promise<void>((resolve) => {
    child.once('error', () => {
      failed = true
      failures.add(name)
    })
    child.once('close', (code) => {
      clearInterval(timer)
      readers.forEach((r) => r.close())
      flush()
      if (failed || code !== 0) failures.add(name)
      workers.delete(id)
      resolve()
    })
  })
  workers.set(id, { child, done, ref, redactions })
  return id
}
export async function reconcileServiceLogs() {
  const projects =
    await sql`select ref,runtime_secrets from openstead.projects where status='ACTIVE_HEALTHY' and runtime_secrets is not null and ${runtimeProjectScope('ref')}`
  const active = new Set<string>()
  for (const p of projects) {
    const secret = openRuntimeSecrets(p.runtime_secrets),
      redactions = [
        secret.password,
        secret.adminPassword,
        secret.authenticatorPassword,
        secret.jwtSecret,
        ...Object.values(secret.edgeSecrets),
        ...secret.apiKeys.map((k) => k.value),
      ]
    const pipelines =
      await sql`select id,destination_encrypted from openstead.pipelines where project_ref=${p.ref}`
    for (const pipeline of pipelines) {
      const name = `openstead-etl-${pipeline.id}`,
        secrets = destinationSecrets(openDestination(pipeline.destination_encrypted))
      try {
        active.add(await collect(p.ref, name, 'pipelines', [...redactions, ...secrets]))
      } catch {
        failures.add(name)
      }
    }
    for (const [suffix, type] of Object.entries(sources)) {
      const name = `openstead-project-${p.ref}-${suffix}`
      try {
        active.add(await collect(p.ref, name, type, redactions))
      } catch {
        failures.add(name)
      }
    }
  }
  for (const [id, worker] of workers)
    if (!active.has(id)) {
      worker.child.kill()
      await worker.done
    }
}
export async function stopServiceLogs() {
  for (const w of workers.values()) w.child.kill()
  await Promise.all([...workers.values()].map((w) => w.done))
  for (const db of stores.values()) db.close()
  stores.clear()
}
export async function purgeServiceLogs(ref: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  const pending = [...workers.values()].filter((worker) => worker.ref === ref)
  for (const worker of pending) worker.child.kill()
  await Promise.all(pending.map((worker) => worker.done))
  stores.get(ref)?.close()
  stores.delete(ref)
  const path = resolve(
    process.env.OPENSTEAD_SERVICE_LOG_DIR ?? '.data/service-logs',
    ref + '.sqlite'
  )
  for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true })
  for (const name of failures)
    if (name.startsWith(`openstead-project-${ref}-`)) failures.delete(name)
}
export function recordRealtimeGateway(ref: string, status: number, outcome: string) {
  if (status === 101)
    void recordProjectActivity(ref).catch(() => console.error('Could not record project activity.'))
  try {
    store(ref)
      .prepare('insert into logs values(?,?,?,?,?,?)')
      .run(
        randomUUID(),
        Date.now() * 1000,
        'realtime',
        status >= 400 ? 'warning' : 'success',
        outcome,
        JSON.stringify({ method: 'GET', pathname: `/project/${ref}/realtime/v1/websocket`, status })
      )
    failures.delete(`openstead-project-${ref}-realtime-gateway`)
  } catch {
    failures.add(`openstead-project-${ref}-realtime-gateway`)
    console.error('Realtime gateway log persistence failed.')
  }
}
export async function captureGatewayLog(c: Context<Env>, next: Next) {
  const match = /^\/project\/([a-f0-9]{20})\//.exec(c.req.path)
  if (!match || c.req.method === 'OPTIONS') return next()
  const started = Date.now()
  await next()
  try {
    const [project] =
      await sql`select 1 from openstead.projects where ref=${match[1]} and ${runtimeProjectScope('ref')} and status<>'REMOVED'`
    if (!project) return
    const status = c.res.status
    if (
      status >= 200 && status < 400 &&
      /^\/project\/[a-f0-9]{20}\/(?:rest|graphql|auth|storage|functions|realtime)\/v1(?:\/|$)/.test(c.req.path) &&
      !/\/auth\/v1\/(?:health|settings|\.well-known(?:\/|$))/.test(c.req.path)
    ) await recordProjectActivity(match[1])
    const metadata = {
      method: c.req.method,
      pathname: c.req.path.slice(0, 2048),
      status,
      duration_ms: Date.now() - started,
      request_bytes: /^\d+$/.test(c.req.header('content-length') ?? '')
        ? Number(c.req.header('content-length'))
        : null,
      response_bytes: /^\d+$/.test(c.res.headers.get('content-length') ?? '')
        ? Number(c.res.headers.get('content-length'))
        : null,
      cache_status: c.res.headers.get('cf-cache-status'),
      error_code: c.res.headers.get('x-sb-error-code') ?? c.res.headers.get('sb-error-code'),
    }
    const db = store(match[1])
    db.prepare('insert into logs values(?,?,?,?,?,?)').run(
      randomUUID(),
      Date.now() * 1000,
      'edge',
      status >= 500 ? 'error' : status >= 400 ? 'warning' : 'success',
      `${c.req.method} ${status}`,
      JSON.stringify(metadata)
    )
    db.prepare('delete from logs where timestamp<?').run((Date.now() - 7 * 86400000) * 1000)
    failures.delete(`openstead-project-${match[1]}-gateway`)
  } catch {
    failures.add(`openstead-project-${match[1]}-gateway`)
    console.error('Gateway log persistence failed. Check the log storage volume.')
  }
}
const querySchema = z
  .object({
    start: z.string().datetime(),
    end: z.string().datetime(),
    kind: z.enum(['list', 'inspect', 'facets', 'chart']).default('list'),
    limit: z.number().int().min(1).max(1000).default(50),
    id: z.string().max(64).optional(),
    before: z.object({ timestamp: z.number(), id: z.string().max(64) }).optional(),
    filters: z
      .array(
        z.object({
          column: z.enum([
            'level',
            'log_type',
            'method',
            'status',
            'pathname',
            'event_message',
            'pipeline_id',
          ]),
          operator: z.enum(['eq', 'neq', 'in', 'ilike', 'not.ilike']),
          value: z.string().max(1000),
        })
      )
      .max(30)
      .default([]),
  })
  .strict()
  .refine(
    (q) =>
      Date.parse(q.end) >= Date.parse(q.start) &&
      Date.parse(q.end) - Date.parse(q.start) <= 7 * 86400000,
    'Select up to seven days.'
  )
export const projectServiceLogs = new Hono<Env>()
projectServiceLogs.post('/platform/projects/:ref/runtime/logs', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  const q = querySchema.parse(await c.req.json()),
    db = store(p.ref)
  const raw = db
    .prepare(
      'select * from logs where timestamp>=? and timestamp<? order by timestamp desc,id desc limit 10001'
    )
    .all(Date.parse(q.start) * 1000, Date.parse(q.end) * 1000)
  if (raw.length > 10000)
    throw new HTTPException(422, { message: 'Narrow the log time range to inspect these results.' })
  const sourceFilters = q.filters.filter(
    (f) => f.column === 'log_type' && (f.operator === 'eq' || f.operator === 'in')
  )
  const requested = sourceFilters.length
    ? sourceFilters.flatMap((filter) => filter.value.split(','))
    : undefined
  const unavailable = Object.entries(sources).some(
    ([suffix, type]) =>
      (!requested || requested.includes(type)) &&
      failures.has(`openstead-project-${p.ref}-${suffix}`)
  )
  if (
    unavailable ||
    ((!requested || requested.includes('edge')) &&
      failures.has(`openstead-project-${p.ref}-gateway`))
  )
    throw new HTTPException(503, {
      message: 'Service log collection is unavailable and will retry.',
    })
  const rows = raw.map((r) => {
    const metadata = JSON.parse(String(r.metadata))
    return {
      id: String(r.id),
      timestamp: Number(r.timestamp),
      log_type: String(r.log_type),
      level: String(r.level),
      event_message: String(r.event_message),
      metadata,
      pipeline_id: metadata.pipeline_id_v2 ?? null,
      method: metadata.method ?? null,
      pathname: metadata.pathname ?? null,
      status: metadata.status ?? null,
      log_count: null,
      logs: null,
    }
  })
  const includeFunctions =
    q.kind === 'facets' ||
    requested?.some((type) => type === 'edge function' || type === 'edge function runtime')
  const functionRows = includeFunctions
    ? readFunctionLogRows(p.ref, Date.parse(q.start), Date.parse(q.end)).rows.map((r) => ({
        ...r,
        pipeline_id: null,
      }))
    : []
  if (rows.length + functionRows.length > 10000)
    throw new HTTPException(422, { message: 'Narrow the log time range to inspect these results.' })
  const allRows = [...rows, ...functionRows].sort(
    (a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id)
  )
  const matches = (row: (typeof allRows)[number], exclude?: string) =>
    matchesLogFilters(row, q.filters, exclude)
  const filtered = allRows.filter((row) => matches(row))
  if (q.kind === 'facets') {
    const result = [{ facet: 'total', value: 'all', count: filtered.length }]
    for (const column of [
      'log_type',
      'level',
      'method',
      'status',
      'pathname',
      'pipeline_id',
    ] as const) {
      const counts = new Map<string, number>()
      for (const r of allRows.filter((row) => matches(row, column))) {
        if (r[column] !== null) {
          const value = String(r[column])
          counts.set(value, (counts.get(value) ?? 0) + 1)
        }
      }
      for (const [value, count] of counts) result.push({ facet: column, value, count })
    }
    return c.json({ result, error: null })
  }
  if (q.kind === 'chart') {
    const width = Date.parse(q.end) - Date.parse(q.start) > 12 * 3600000 ? 3600000000 : 60000000,
      buckets = new Map<
        number,
        { time_bucket: number; success: number; warning: number; error: number }
      >()
    for (const row of filtered) {
      const bucket = Math.floor(row.timestamp / width) * width,
        value = buckets.get(bucket) ?? { time_bucket: bucket, success: 0, warning: 0, error: 0 }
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
  return c.json({
    result: filtered
      .filter(
        (r) =>
          (!q.id || r.id === q.id) &&
          (!q.before ||
            r.timestamp < q.before.timestamp ||
            (r.timestamp === q.before.timestamp && r.id < q.before.id))
      )
      .slice(0, q.limit),
    error: null,
    collection_status: [...failures].some((name) =>
      name.startsWith('openstead-project-' + p.ref + '-')
    )
      ? 'degraded'
      : 'active',
  })
})

export function projectServiceHealthBuckets(ref: string, start: number, end: number, bucketMs: number) {
  const units = bucketMs * 1000
  return store(ref)
    .prepare(
      `select cast(timestamp / ? as integer) * ? as bucket, log_type as service, level, count(*) as count
       from logs where timestamp >= ? and timestamp < ?
       group by bucket, service, level order by bucket`
    )
    .all(units, units, start * 1000, end * 1000) as {
      bucket: number
      service: string
      level: string
      count: number
    }[]
}

export function reportServiceEvents(ref: string, start: number, end: number) {
  const rows = store(ref)
    .prepare('select * from logs where timestamp>=? and timestamp<? order by timestamp limit 10001')
    .all(start * 1000, end * 1000)
  if (rows.length > 10000)
    throw new HTTPException(422, { message: 'Narrow the report time range.' })
  return rows
}
