import { getProjectMetrics } from './project-metrics.ts'
import { executeSettingsQuery } from './project-settings-query.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import postgres from 'postgres'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { openRuntimeSecrets } from './project-runtime.ts'
export const projectOverview = new Hono<Env>()
projectOverview.get('/platform/projects/:ref/load-balancers', authenticate, async (c) => {
  await projectAccess(c.get('account').id, c.req.param('ref'))
  return c.json([])
})
projectOverview.get('/platform/projects/:ref/config/supavisor', authenticate, async (c) => {
  await projectAccess(c.get('account').id, c.req.param('ref'))
  return c.json([])
})
projectOverview.get(
  '/platform/projects/:ref/analytics/endpoints/usage.api-counts',
  authenticate,
  async (c) => {
    const p = await projectAccess(c.get('account').id, c.req.param('ref'))
    const interval = z.enum(['1hr', '1day', '7day']).parse(c.req.query('interval'))
    const days = interval === '7day' ? 7 : interval === '1day' ? 1 : 1 / 24
    const unit = interval === '7day' ? 'day' : interval === '1day' ? 'hour' : 'minute'
    const rows = await sql<
      { timestamp: Date; total_rest_requests: number; error_count: number; warning_count: number }[]
    >`select date_trunc(${unit},bucket) as timestamp,sum(ok_count+warning_count+error_count)::int as total_rest_requests,sum(error_count)::int as error_count,sum(warning_count)::int as warning_count from openstead.project_api_metrics where project_ref=${p.ref} and bucket>=now()-${days}*interval '1 day' group by 1 order by 1`
    const storage =
      await sql`select date_trunc(${unit},bucket) as timestamp,sum(requests)::int as total_storage_requests,sum(errors)::int as errors from openstead.project_storage_metrics where project_ref=${p.ref} and bucket>=now()-${days}*interval '1 day' group by 1 order by 1`
    const combined = new Map(
      rows.map((r) => [
        r.timestamp.toISOString(),
        {
          ...r,
          timestamp: r.timestamp.toISOString(),
          total_storage_requests: 0,
          total_auth_requests: 0,
          total_realtime_requests: 0,
        },
      ])
    )
    for (const row of storage) {
      const timestamp = row.timestamp.toISOString()
      const existing = combined.get(timestamp)
      if (existing) {
        existing.total_storage_requests = row.total_storage_requests
        existing.error_count += row.errors
      } else
        combined.set(timestamp, {
          timestamp,
          total_rest_requests: 0,
          total_storage_requests: row.total_storage_requests,
          error_count: row.errors,
          warning_count: 0,
          total_auth_requests: 0,
          total_realtime_requests: 0,
        })
    }
    return c.json({
      result: [...combined.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp)),
    })
  }
)
projectOverview.get('/platform/projects/:ref/infra-monitoring', authenticate, getProjectMetrics)
projectOverview.post('/platform/pg-meta/:ref/query', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  // Only this hardcoded metadata read is enabled here; caller-supplied SQL is never executed.
  if (!['migrations', 'max-connections', 'database-size'].includes(c.req.query('key') ?? ''))
    return executeSettingsQuery(c)
  if (p.status !== 'ACTIVE_HEALTHY' || !p.runtime_secrets || !p.db_port)
    throw new HTTPException(409, { message: 'Resume the project to read database metadata.' })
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
    if (c.req.query('key') === 'database-size')
      return c.json(await db`select sum(pg_database_size(datname))::float8 as db_size from pg_database`)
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
