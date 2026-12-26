import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import type { Context } from 'hono'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { sql } from './database.ts'
import { openRuntimeSecrets, sealRuntimeSecrets } from './project-runtime.ts'
import {
  cidr,
  ensureConnections,
  reconcileConnections,
  projectAdmin,
  savedConnections,
} from './project-connection-runtime.ts'
export const projectConnectionApi = new Hono<Env>()
async function access(c: Context<Env>, write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (p.status !== 'ACTIVE_HEALTHY' || !p.db_port || !p.runtime_secrets)
    throw new HTTPException(409, {
      message: 'Resume the project to configure database connections.',
    })
  if (p.high_availability)
    throw new HTTPException(409, {
      message: 'Connection configuration is managed by the High Availability cluster.',
    })
  return p
}
const poolResponse = (state: Awaited<ReturnType<typeof ensureConnections>>) => ({
  enabled: true,
  pool_mode: 'transaction',
  default_pool_size: state.config.default_pool_size,
  max_client_conn: state.config.max_client_conn,
  ignore_startup_parameters: 'extra_float_digits',
  database: 'postgres',
  db_host: '127.0.0.1',
  db_port: state.port,
  session_port: state.sessionPort,
  connection_string: `postgresql://postgres:[YOUR-DATABASE-PASSWORD]@127.0.0.1:${state.port}/postgres?sslmode=require`,
  db_user: 'postgres',
})
projectConnectionApi.get('/platform/projects/:ref/config/pgbouncer', authenticate, async (c) =>
  c.json(poolResponse(await ensureConnections(await access(c))))
)
projectConnectionApi.patch('/platform/projects/:ref/config/pgbouncer', authenticate, async (c) => {
  const p = await access(c, true)
  const b = z
    .object({
      default_pool_size: z.number().int().min(1).max(25).nullable().optional(),
      max_client_conn: z.literal(200).nullable().optional(),
      ignore_startup_parameters: z.literal('extra_float_digits').optional(),
    })
    .strict()
    .parse(await c.req.json())
  return c.json(
    poolResponse(
      await reconcileConnections(p, {
        default_pool_size: b.default_pool_size === null ? 15 : b.default_pool_size,
        max_client_conn: b.max_client_conn === null ? 200 : b.max_client_conn,
      })
    )
  )
})
projectConnectionApi.get('/v1/projects/:ref/ssl-enforcement', authenticate, async (c) => {
  const state = await ensureConnections(await access(c))
  return c.json({ currentConfig: { database: state.config.ssl }, appliedSuccessfully: true })
})
projectConnectionApi.put('/v1/projects/:ref/ssl-enforcement', authenticate, async (c) => {
  const p = await access(c, true),
    b = z
      .object({ requestedConfig: z.object({ database: z.boolean() }).strict() })
      .strict()
      .parse(await c.req.json())
  await reconcileConnections(p, { ssl: b.requestedConfig.database })
  return c.json({ currentConfig: b.requestedConfig, appliedSuccessfully: true })
})
projectConnectionApi.get('/v1/projects/:ref/network-restrictions', authenticate, async (c) => {
  const state = await ensureConnections(await access(c))
  return c.json({
    entitlement: 'allowed',
    status: 'applied',
    config: {
      dbAllowedCidrs: state.config.dbAllowedCidrs,
      dbAllowedCidrsV6: state.config.dbAllowedCidrsV6,
    },
  })
})
projectConnectionApi.post(
  '/v1/projects/:ref/network-restrictions/apply',
  authenticate,
  async (c) => {
    const p = await access(c, true)
    const b = z
      .object({ dbAllowedCidrs: z.array(cidr).max(64), dbAllowedCidrsV6: z.array(cidr).max(64) })
      .strict()
      .parse(await c.req.json())
    await reconcileConnections(p, b)
    return c.json({ entitlement: 'allowed', status: 'applied', config: b })
  }
)
projectConnectionApi.get('/project/:ref/database-ca.crt', async (c) => {
  const ref = z
    .string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(c.req.param('ref'))
  const state = await savedConnections(ref)
  if (!state.certificate)
    throw new HTTPException(404, {
      message: 'Connect to the project to initialize its certificate.',
    })
  c.header('Content-Type', 'application/x-x509-ca-cert')
  c.header('Content-Disposition', 'attachment; filename="openstead-database.crt"')
  return c.body(state.certificate)
})
projectConnectionApi.post('/v1/projects/:ref/network-bans/retrieve', authenticate, async (c) => {
  await access(c)
  return c.json({ banned_ipv4_addresses: [] })
})
projectConnectionApi.delete('/v1/projects/:ref/network-bans', authenticate, async (c) => {
  await access(c, true)
  z.object({
    ipv4_addresses: z
      .array(z.string().ip({ version: 'v4' }))
      .min(1)
      .max(1),
  })
    .strict()
    .parse(await c.req.json())
  throw new HTTPException(404, { message: 'This IP address is not currently banned.' })
})
projectConnectionApi.patch('/platform/projects/:ref/db-password', authenticate, async (c) => {
  const p = await access(c, true)
  const b = z
    .object({
      password: z
        .string()
        .min(12)
        .max(128)
        .refine(
          (value) =>
            [...value].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127),
          'Passwords cannot contain control characters.'
        ),
    })
    .strict()
    .parse(await c.req.json())
  const lock = await sql.reserve()
  await lock`select pg_advisory_lock(hashtextextended(${p.ref},29030))`
  const db = projectAdmin(p)
  const secret = openRuntimeSecrets(p.runtime_secrets!)
  try {
    await sql.begin(async (tx) => {
      await tx`select ref from openstead.projects where ref=${p.ref} for update`
      const [current] = await tx`select runtime_secrets from openstead.projects where ref=${p.ref}`
      const latest = openRuntimeSecrets(current.runtime_secrets)
      if (latest.password !== secret.password)
        throw new HTTPException(409, {
          message: 'The database password changed. Refresh and try again.',
        })
      const [statement] =
        await db`select format('alter role postgres password %L',${b.password}::text) as query`
      await db.unsafe(statement.query)
      try {
        await tx`update openstead.projects set runtime_secrets=${sealRuntimeSecrets({ ...latest, password: b.password })},updated_at=now() where ref=${p.ref}`
      } catch (error) {
        const [restore] =
          await db`select format('alter role postgres password %L',${secret.password}::text) as query`
        await db.unsafe(restore.query)
        throw error
      }
    })
    const updated = {
      ...p,
      runtime_secrets: sealRuntimeSecrets({ ...secret, password: b.password }),
    }
    try {
      await reconcileConnections(updated)
    } catch {
      throw new HTTPException(503, {
        message:
          'The password was updated, but the connection pooler is recovering. Retry with the same password.',
      })
    }
    await db`select pg_terminate_backend(pid) from pg_stat_activity where usename='postgres' and pid<>pg_backend_pid()`
    return c.json({ message: 'Database password updated.' })
  } finally {
    try {
      await db.end()
    } finally {
      try {
        await lock`select pg_advisory_unlock(hashtextextended(${p.ref},29030))`
      } finally {
        lock.release()
      }
    }
  }
})
