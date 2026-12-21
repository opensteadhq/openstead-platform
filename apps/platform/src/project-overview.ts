import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import postgres from 'postgres'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { docker, openRuntimeSecrets } from './project-runtime.ts'
export const projectOverview = new Hono<Env>()
projectOverview.get('/platform/projects/:ref/load-balancers', authenticate, async (c) => {
  await projectAccess(c.get('account').id, c.req.param('ref'))
  return c.json([])
})
projectOverview.get('/platform/projects/:ref/config/supavisor', authenticate, async (c) => {
  await projectAccess(c.get('account').id, c.req.param('ref'))
  return c.json([])
})
projectOverview.get('/platform/projects/:ref/config/pgbouncer', authenticate, async (c) => {
  await projectAccess(c.get('account').id, c.req.param('ref'))
  return c.json({ enabled: false })
})
projectOverview.get('/v1/projects/:ref/branches', authenticate, async (c) => {
  await projectAccess(c.get('account').id, c.req.param('ref'))
  return c.json([])
})
projectOverview.get('/platform/database/:ref/backups', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  return c.json({
    region: p.region,
    walg_enabled: false,
    pitr_enabled: false,
    backups: [],
    physicalBackupData: {},
  })
})
projectOverview.get(
  '/platform/projects/:ref/analytics/endpoints/usage.api-counts',
  authenticate,
  async (c) => {
    const p = await projectAccess(c.get('account').id, c.req.param('ref'))
    const interval = z.enum(['1hr', '1day', '7day']).parse(c.req.query('interval'))
    const days = interval === '7day' ? 7 : interval === '1day' ? 1 : 1 / 24
    const unit = interval === '7day' ? 'day' : interval === '1day' ? 'hour' : 'minute'
    const rows =
      await sql`select date_trunc(${unit},bucket) as timestamp,sum(ok_count+warning_count+error_count)::int as total_rest_requests,sum(error_count)::int as error_count,sum(warning_count)::int as warning_count from openstead.project_api_metrics where project_ref=${p.ref} and bucket>=now()-${days}*interval '1 day' group by 1 order by 1`
    return c.json({
      result: rows.map((r) => ({
        ...r,
        timestamp: r.timestamp.toISOString(),
        total_auth_requests: 0,
        total_storage_requests: 0,
        total_realtime_requests: 0,
      })),
    })
  }
)
projectOverview.get('/platform/projects/:ref/infra-monitoring', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.status !== 'ACTIVE_HEALTHY')
    throw new HTTPException(409, { message: 'Resume the project to read metrics.' })
  const name =
    'openstead-project-' +
    z
      .string()
      .regex(/^[a-f0-9]{20}$/)
      .parse(p.ref) +
    '-db'
  const snapshot = z
    .object({ CPUPerc: z.string(), MemPerc: z.string() })
    .parse(JSON.parse(await docker(['stats', '--no-stream', '--format', '{{json .}}', name])))
  const values = {
    avg_cpu_usage: parseFloat(snapshot.CPUPerc),
    ram_usage: parseFloat(snapshot.MemPerc),
  }
  if (!Object.values(values).every(Number.isFinite))
    throw new HTTPException(503, { message: 'Runtime metrics are unavailable. Retry shortly.' })
  return c.json({
    data: [
      {
        period_start: new Date().toISOString(),
        values: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)])),
      },
    ],
    series: Object.fromEntries(
      Object.entries(values).map(([k, v]) => [
        k,
        { yAxisLimit: 100, format: 'percent', total: v, totalAverage: v },
      ])
    ),
    errors: {
      disk_fs_used_system: { message: 'Disk telemetry is not configured.' },
      disk_fs_used_wal: { message: 'Disk telemetry is not configured.' },
      pg_database_size: { message: 'Disk telemetry is not configured.' },
      disk_fs_size: { message: 'Disk telemetry is not configured.' },
      pg_stat_database_num_backends: {
        message: 'Historical connection telemetry is not configured.',
      },
    },
  })
})
projectOverview.post('/platform/pg-meta/:ref/query', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  // Only this hardcoded metadata read is enabled here; caller-supplied SQL is never executed.
  if (!['migrations', 'max-connections'].includes(c.req.query('key') ?? ''))
    throw new HTTPException(503, {
      message: 'This database management query is not configured yet.',
    })
  if (p.status !== 'ACTIVE_HEALTHY' || !p.runtime_secrets || !p.db_port)
    throw new HTTPException(409, { message: 'Resume the project to read its migrations.' })
  const db = postgres({
    host: '127.0.0.1',
    port: p.db_port,
    username: 'postgres',
    password: openRuntimeSecrets(p.runtime_secrets).password,
    database: 'postgres',
    max: 1,
    connect_timeout: 3,
    connection: { statement_timeout: 3000, default_transaction_read_only: true },
  })
  try {
    if (c.req.query('key') === 'max-connections')
      return c.json(await db`select current_setting('max_connections') as max_connections`)
    const [{ exists }] =
      await db`select to_regclass('supabase_migrations.schema_migrations') is not null as exists`
    if (!exists) return c.json([])
    const result =
      await db`select version,to_jsonb(m)->>'name' as name from supabase_migrations.schema_migrations m order by version desc limit 100`
    return c.json(result)
  } finally {
    await db.end()
  }
})
export async function recordApiMetric(ref: string, status: number) {
  await sql`insert into openstead.project_api_metrics(project_ref,bucket,ok_count,warning_count,error_count) values(${ref},date_trunc('minute',now()),${status < 400 ? 1 : 0},${status >= 400 && status < 500 ? 1 : 0},${status >= 500 ? 1 : 0}) on conflict(project_ref,bucket) do update set ok_count=project_api_metrics.ok_count+excluded.ok_count,warning_count=project_api_metrics.warning_count+excluded.warning_count,error_count=project_api_metrics.error_count+excluded.error_count`
}
