import { realtimeAdmin, realtimeDefaults } from './project-realtime-runtime.ts'
import {
  parseRealtimeMetrics,
  realtimeHealthFindings,
  type PrometheusSample,
} from './realtime-health.ts'
import { readFunctionLogRows } from './project-edge-telemetry.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { projectAdmin } from './project-connection-runtime.ts'
import { sql } from './database.ts'
export const projectHealthAdvisors = new Hono<Env>()
const realtimeSamples = new Map<string, { time: number; samples: PrometheusSample[] }>()
const names = [
  'instance_db_down',
  'db_not_reachable',
  'db_connection_limit_reached',
  'log_data_api_error_rate_high',
  'log_auth_error_rate_high',
  'log_storage_error_rate_high',
  'log_edge_function_error_rate_high',
  'instance_alert_firing',
  'realtime_authorization_timeouts',
  'realtime_postgres_changes_spike',
  'realtime_concurrent_users_near_limit',
] as const
const bodySchema = z
  .object({
    data: z
      .object({
        type: z.literal('project_advisors'),
        attributes: z
          .object({
            lints: z
              .array(z.object({ name: z.enum(names) }).strict())
              .min(1)
              .max(20),
          })
          .strict(),
      })
      .strict(),
  })
  .strict()
export function healthFinding(
  name: string,
  detail: string,
  metadata: Record<string, unknown> = {}
) {
  return {
    name,
    title: name
      .split('_')
      .map((w) => w[0].toUpperCase() + w.slice(1))
      .join(' '),
    level: 'WARN',
    facing: 'EXTERNAL',
    categories: ['HEALTH'],
    description: detail,
    detail,
    remediation: 'https://openstead.tech/docs/guides/platform/troubleshooting',
    metadata,
    cache_key: name,
  }
}
projectHealthAdvisors.post('/v2/projects/:ref/advisors/run', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'), false)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  const body = bodySchema.parse(await c.req.json()),
    requested = new Set(body.data.attributes.lints.map((l) => l.name))
  const findings: ReturnType<typeof healthFinding>[] = []
  const add = (
    name: (typeof names)[number],
    detail: string,
    metadata: Record<string, unknown> = {}
  ) => {
    if (requested.has(name)) findings.push(healthFinding(name, detail, metadata))
  }
  if (p.status !== 'ACTIVE_HEALTHY')
    return c.json({
      data: {
        type: 'project_advisors',
        attributes: {
          lints: [
            healthFinding(
              'project_not_active',
              'Resume the project before running live health checks.'
            ),
          ],
        },
      },
    })
  const db = projectAdmin(p)
  try {
    const [state] =
      await db`select current_setting('max_connections')::int as maximum,(select count(*)::int from pg_stat_activity) as connections`
    if (state.connections / state.maximum >= 0.9)
      add(
        'db_connection_limit_reached',
        'Database connections are at least 90% of the configured limit.',
        { connections: state.connections, limit: state.maximum }
      )
  } catch {
    add('db_not_reachable', 'The database health probe could not establish a connection.')
    add('instance_db_down', 'The database did not respond to its health probe.')
  } finally {
    await db.end()
  }
  const [metrics] =
    await sql`select max(cpu_percent)::float8 as cpu,max(ram_percent)::float8 as ram from openstead.project_resource_metrics where project_ref=${p.ref} and sampled_at>now()-interval '5 minutes'`
  if (metrics.cpu >= 95 || metrics.ram >= 95)
    add('instance_alert_firing', 'Recent database resource usage reached 95%.', {
      cpu_percent: metrics.cpu,
      ram_percent: metrics.ram,
    })
  const [api] =
    await sql`select coalesce(sum(ok_count+warning_count+error_count),0)::float8 as requests,coalesce(sum(error_count),0)::float8 as errors from openstead.project_api_metrics where project_ref=${p.ref} and bucket>now()-interval '5 minutes'`
  const [auth] =
    await sql`select coalesce(sum(requests),0)::float8 as requests,coalesce(sum(requests) filter(where status>=500),0)::float8 as errors from openstead.project_auth_metrics where project_ref=${p.ref} and bucket>now()-interval '5 minutes'`
  const [storage] =
    await sql`select coalesce(sum(requests),0)::float8 as requests,coalesce(sum(errors),0)::float8 as errors from openstead.project_storage_metrics where project_ref=${p.ref} and bucket>now()-interval '5 minutes'`
  for (const [name, value] of [
    ['log_data_api_error_rate_high', api],
    ['log_auth_error_rate_high', auth],
    ['log_storage_error_rate_high', storage],
  ] as const)
    if (value.requests >= 20 && value.errors / value.requests >= 0.1)
      add(name, 'At least 10% of recent requests failed in a five-minute window.', {
        requests: value.requests,
        errors: value.errors,
      })
  if (requested.has('log_edge_function_error_rate_high')) {
    try {
      const rows = readFunctionLogRows(p.ref, Date.now() - 300000, Date.now()).invocationRows
      const errors = rows.filter((r) => Number(r.status) >= 500).length
      if (rows.length >= 20 && errors / rows.length >= 0.1)
        add(
          'log_edge_function_error_rate_high',
          'At least 10% of recent function invocations returned server errors.',
          { requests: rows.length, errors }
        )
    } catch {
      findings.push(
        healthFinding('advisor_check_unavailable', 'Function telemetry could not be read.', {
          checks: ['log_edge_function_error_rate_high'],
        })
      )
    }
  }
  if ([...requested].some((n) => n.startsWith('realtime_'))) {
    try {
      const response = await realtimeAdmin(p, '/metrics')
      if (!response.ok) throw Error('Realtime telemetry unavailable')
      const samples = parseRealtimeMetrics(await response.text())
      if (!samples.some((r) => r.name === 'realtime_connections_global_connected_cluster'))
        throw Error('Incomplete Realtime telemetry')
      const previous = realtimeSamples.get(p.ref)
      const baseline =
        previous && Date.now() - previous.time <= 300000 ? previous.samples : undefined
      for (const finding of realtimeHealthFindings(
        samples,
        Number(p.realtime_config?.max_concurrent_users ?? realtimeDefaults.max_concurrent_users),
        baseline
      ))
        if (requested.has(finding.name as (typeof names)[number]))
          findings.push(healthFinding(finding.name, finding.detail, finding.metadata))
      realtimeSamples.set(p.ref, { time: Date.now(), samples })
    } catch {
      findings.push(
        healthFinding('advisor_check_unavailable', 'Realtime telemetry could not be read.', {
          checks: [...requested].filter((n) => n.startsWith('realtime_')),
        })
      )
    }
  }
  return c.json({ data: { type: 'project_advisors', attributes: { lints: findings } } })
})
