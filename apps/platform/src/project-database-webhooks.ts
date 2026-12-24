import { readFile } from 'node:fs/promises'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import postgres from 'postgres'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { openRuntimeSecrets } from './project-runtime.ts'

const migration = await readFile(
  new URL('../runtime/postgres/webhooks.sql', import.meta.url),
  'utf8'
)
export const projectDatabaseWebhooks = new Hono<Env>()
projectDatabaseWebhooks.post('/platform/database/:ref/hook-enable', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (!['owner', 'administrator', 'developer'].includes(p.role))
    throw new HTTPException(403, { message: 'Your role cannot enable database webhooks.' })
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (p.status !== 'ACTIVE_HEALTHY' || !p.runtime_secrets || !p.db_port)
    throw new HTTPException(409, {
      message: 'Resume the project before enabling database webhooks.',
    })
  const db = postgres({
    host: '127.0.0.1',
    port: p.db_port,
    username: 'openstead_admin',
    password: openRuntimeSecrets(p.runtime_secrets).adminPassword,
    database: 'postgres',
    max: 1,
    connect_timeout: 3,
    connection: { statement_timeout: 15000 },
  })
  try {
    await db`select pg_advisory_lock(5959001)`
    const [installed] =
      await db`select to_regprocedure('supabase_functions.http_request()') is not null as enabled`
    if (!installed.enabled) await db.unsafe(migration)
    return c.json({ enabled: true })
  } finally {
    await db.end()
  }
})
