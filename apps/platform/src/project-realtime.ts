import { entitlements } from './plan-entitlements.ts'
import { sql } from './database.ts'
import { openRuntimeSecrets } from './project-runtime.ts'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { realtimeAdmin, realtimeDefaults } from './project-realtime-runtime.ts'
export const projectRealtime = new Hono<Env>()
const limits = z.number().int().min(1)
export const realtimeConfigSchema = z
  .object({
    private_only: z.boolean().optional(),
    connection_pool: limits.max(5).optional(),
    postgres_changes_pool: limits.max(5).optional(),
    max_concurrent_users: limits.max(250).optional(),
    max_events_per_second: limits.max(100).optional(),
    max_bytes_per_second: limits.max(100000).optional(),
    max_channels_per_client: limits.max(100).optional(),
    max_joins_per_second: limits.max(100).optional(),
    max_presence_events_per_second: limits.max(100).optional(),
    max_payload_size_in_kb: limits.max(100).optional(),
    suspend: z.boolean().optional(),
    presence_enabled: z.boolean().optional(),
  })
  .strict()
async function access(c: Context<Env>, write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (p.status !== 'ACTIVE_HEALTHY' || !p.realtime_port)
    throw new HTTPException(503, { message: 'Project Realtime is not ready.' })
  return p
}
projectRealtime.get('/platform/projects/:ref/config/realtime', authenticate, async (c) => {
  const p = await access(c),
    r = await realtimeAdmin(p, `/api/tenants/${p.ref}`)
  if (!r.ok)
    throw new HTTPException(502, { message: 'Realtime configuration could not be retrieved.' })
  const body = (await r.json()) as { data?: Record<string, unknown> },
    tenant = body.data ?? {}
  return c.json(
    Object.fromEntries(
      Object.entries(realtimeDefaults).map(([k, v]) => [
        k,
        tenant[k] ?? p.realtime_config?.[k] ?? v,
      ])
    )
  )
})
projectRealtime.patch('/platform/projects/:ref/config/realtime', authenticate, async (c) => {
  const p = await access(c, true),
    body = realtimeConfigSchema.parse(await c.req.json())
  const secret = openRuntimeSecrets(p.runtime_secrets!)
  const [billing] =
    await sql`select coalesce(plan,'free') as plan from openstead.billing_accounts where organization_id=${p.organization_id}`
  const config = { ...realtimeDefaults, ...p.realtime_config, ...body }
  config.max_concurrent_users = Math.min(
    config.max_concurrent_users,
    entitlements(billing?.plan).realtimeConnections
  )
  const r = await realtimeAdmin(p, `/api/tenants/${p.ref}`, 'PUT', {
    tenant: {
      ...config,
      extensions: [
        {
          type: 'postgres_cdc_rls',
          settings: {
            db_name: 'postgres',
            db_host: `openstead-project-${p.ref}-db`,
            db_user: 'openstead_admin',
            db_password: secret.adminPassword,
            db_port: '5432',
            region: p.region,
            db_pool: config.connection_pool,
            subcriber_pool_size: config.postgres_changes_pool,
            poll_interval_ms: 100,
            poll_max_record_bytes: 1048576,
            ssl_enforced: false,
          },
        },
      ],
    },
  })
  if (!r.ok)
    throw new HTTPException(502, { message: 'Realtime configuration could not be updated.' })
  await sql`update openstead.projects set realtime_config=${sql.json(config)} where ref=${p.ref}`
  await sql`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.realtime_configuration_updated',${sql.json({ project_ref: p.ref, fields: Object.keys(body) })})`
  return c.json(config)
})
