import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import postgres from 'postgres'
import { z } from 'zod'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { openRuntimeSecrets } from './project-runtime.ts'

const settings = z
  .object({
    log_connections: z.boolean().optional(),
    log_disconnections: z.boolean().optional(),
    statement_timeout: z.number().int().min(0).max(3600000).optional(),
    idle_in_transaction_session_timeout: z.number().int().min(0).max(3600000).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0)

export const projectDatabaseConfig = new Hono<Env>()
projectDatabaseConfig.on(
  ['GET', 'PUT'],
  '/v1/projects/:ref/config/database/postgres',
  authenticate,
  async (c) => {
    const write = c.req.method === 'PUT'
    const project = await projectAccess(c.get('account').id, c.req.param('ref'), write)
    if (project.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    if (project.status !== 'ACTIVE_HEALTHY' || !project.db_port || !project.runtime_secrets)
      throw new HTTPException(409, { message: 'Resume the project to configure its database.' })
    const values = write ? settings.parse(await c.req.json()) : null
    const db = postgres({
      host: '127.0.0.1',
      port: project.db_port,
      database: 'postgres',
      username: 'openstead_admin',
      password: openRuntimeSecrets(project.runtime_secrets).adminPassword,
      max: 1,
      connect_timeout: 3,
      connection: { event_triggers: 'off', statement_timeout: 5000, lock_timeout: 3000 },
    })
    try {
      if (values) {
        if (values.log_connections !== undefined)
          await db.unsafe(
            `ALTER SYSTEM SET log_connections = '${values.log_connections ? 'on' : 'off'}'`
          )
        if (values.log_disconnections !== undefined)
          await db.unsafe(
            `ALTER SYSTEM SET log_disconnections = '${values.log_disconnections ? 'on' : 'off'}'`
          )
        await db`select pg_reload_conf()`
        for (const name of ['statement_timeout', 'idle_in_transaction_session_timeout'] as const) {
          const value = values[name]
          if (value !== undefined)
            await db.unsafe(`ALTER DATABASE postgres SET ${name} = '${value}'`)
        }
      }
      if (
        values &&
        !project.high_availability &&
        (values.statement_timeout !== undefined ||
          values.idle_in_transaction_session_timeout !== undefined)
      )
        await (await import('./project-connection-runtime.ts')).reconcileConnections(project, {})
      const rows = await db<
        { name: string; setting: string }[]
      >`select name,setting from pg_settings where name in ('log_connections','log_disconnections','max_connections','statement_timeout','idle_in_transaction_session_timeout')`
      const defaults = await db<{ name: string; value: string }[]>`
        select split_part(setting,'=',1) as name,split_part(setting,'=',2) as value
        from pg_db_role_setting cross join lateral unnest(setconfig) setting
        where setdatabase=(select oid from pg_database where datname='postgres') and setrole=0
      `
      const result = Object.fromEntries(
        rows.map((row) => [
          row.name,
          row.name.startsWith('log_') ? row.setting === 'on' : Number(row.setting),
        ])
      )
      result.statement_timeout = 0
      result.idle_in_transaction_session_timeout = 0
      for (const row of defaults)
        if (['statement_timeout', 'idle_in_transaction_session_timeout'].includes(row.name)) {
          const parsed = /^(\d+)\s*(ms|s|min|h|d)?$/.exec(row.value)
          if (parsed)
            result[row.name] =
              Number(parsed[1]) *
              ({ ms: 1, s: 1000, min: 60000, h: 3600000, d: 86400000 }[parsed[2] ?? 'ms'] ?? 1)
        }
      return c.json(result)
    } finally {
      await db.end()
    }
  }
)
