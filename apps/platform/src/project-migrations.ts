import { createHash } from 'node:crypto'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import postgres from 'postgres'
import { z } from 'zod'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { openRuntimeSecrets } from './project-runtime.ts'
import { planTableQuery } from './table-query-plan.ts'
import { ensureEventTriggerManagement } from './project-event-triggers.ts'

export const projectMigrations = new Hono<Env>()
const versionSchema = z.string().regex(/^\d{1,20}$/)
async function connection(c: Parameters<typeof authenticate>[0], write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!)
  if (write && !['owner', 'administrator', 'developer'].includes(p.role))
    throw new HTTPException(403, { message: 'Your role cannot apply database migrations.' })
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: c.get('cliMfaError') ?? 'Complete MFA verification.' })
  if (p.status !== 'ACTIVE_HEALTHY' || !p.db_port || !p.runtime_secrets)
    throw new HTTPException(409, {
      message: 'Resume the project and wait for other operations before accessing migrations.',
    })
  const target = c.req.header('x-connection-encrypted')
  if (target && target !== 'openstead-primary:' + p.ref)
    throw new HTTPException(409, { message: 'Select the primary database to access migrations.' })
  if (write && p.high_availability)
    throw new HTTPException(409, {
      message: 'Migration writes are not configured for this High Availability test cluster.',
    })
  const secret = openRuntimeSecrets(p.runtime_secrets)
  return {
    p,
    secret,
    db: postgres({
      host: '127.0.0.1',
      port: p.db_port,
      username: 'postgres',
      password: secret.password,
      database: 'postgres',
      max: 1,
      connect_timeout: 3,
      connection: {
        application_name: 'openstead/migrations',
        statement_timeout: 30000,
        lock_timeout: 3000,
        default_transaction_read_only: !write,
      },
    }),
  }
}
projectMigrations.get('/v1/projects/:ref/database/migrations', authenticate, async (c) => {
  const { db } = await connection(c)
  try {
    const [exists] =
      await db`select to_regclass('supabase_migrations.schema_migrations') is not null as present`
    if (!exists.present) return c.json([])
    const result =
      await db`select version,to_jsonb(m)->>'name' as name from supabase_migrations.schema_migrations m order by version desc limit 10001`
    if (result.length > 10000)
      throw new HTTPException(413, { message: 'Migration history exceeds the supported limit.' })
    return c.json(
      result.map((r) => ({ version: r.version, ...(r.name !== null ? { name: r.name } : {}) }))
    )
  } finally {
    await db.end()
  }
})
projectMigrations.get('/v1/projects/:ref/database/migrations/:version', authenticate, async (c) => {
  const version = versionSchema.parse(c.req.param('version'))
  const { db } = await connection(c)
  try {
    const [exists] =
      await db`select to_regclass('supabase_migrations.schema_migrations') is not null as present`
    if (!exists.present) throw new HTTPException(404, { message: 'Migration not found.' })
    const [row] =
      await db`select to_jsonb(m) as migration from supabase_migrations.schema_migrations m where version=${version}`
    if (!row) throw new HTTPException(404, { message: 'Migration not found.' })
    const m = z
      .object({
        version: z.string(),
        name: z.string().nullable().optional(),
        statements: z.array(z.string()).nullable().optional(),
      })
      .parse(row.migration)
    if ((m.statements ?? []).reduce((n, s) => n + Buffer.byteLength(s), 0) > 980000)
      throw new HTTPException(413, {
        message: 'This migration is too large to display. Open its original local file.',
      })
    return c.json({
      version: m.version,
      ...(m.name !== null && m.name !== undefined ? { name: m.name } : {}),
      ...(m.statements !== null && m.statements !== undefined ? { statements: m.statements } : {}),
    })
  } finally {
    await db.end()
  }
})
projectMigrations.post('/v1/projects/:ref/database/migrations', authenticate, async (c) => {
  const body = z
    .object({ query: z.string().min(1).max(950000), name: z.string().min(1).max(160).optional() })
    .strict()
    .parse(await c.req.json())
  const version = versionSchema.parse(
    c.req.header('X-Openstead-Migration-Version') ??
      new Date().toISOString().replace(/\D/g, '').slice(0, 14)
  )
  const plan = await planTableQuery(body.query, 'editor')
  if (plan.statements.length === 0)
    throw new HTTPException(400, { message: 'Add at least one SQL statement to the migration.' })
  const { db, p, secret } = await connection(c, true)
  const checksum = createHash('sha256').update(body.query.replaceAll('\r\n', '\n')).digest('hex')
  try {
    if (plan.statements.some((s) => s.eventTrigger))
      await ensureEventTriggerManagement(p.db_port!, secret.adminPassword)
    const result = await db.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(714031)`
      await tx`create schema if not exists supabase_migrations`
      await tx`create table if not exists supabase_migrations.schema_migrations(version text primary key,statements text[],name text)`
      await tx`alter table supabase_migrations.schema_migrations add column if not exists statements text[],add column if not exists name text,add column if not exists checksum text`
      const [existing] =
        await tx`select version,name,checksum from supabase_migrations.schema_migrations where version=${version}`
      if (existing) {
        if (existing.checksum !== checksum)
          throw new HTTPException(409, {
            message:
              'This migration version is already recorded with different or unverifiable SQL. Restore the original file and create a new migration for further changes.',
          })
        return { version, name: existing.name, applied: false }
      }
      const [latest] =
        await tx`select version from supabase_migrations.schema_migrations order by version desc limit 1`
      if (latest && version.localeCompare(latest.version) < 0)
        throw new HTTPException(409, {
          message:
            'This migration precedes the recorded history. Create a migration with a newer version.',
        })
      const deadline = Date.now() + 30000
      for (const statement of plan.statements) {
        const remaining = deadline - Date.now()
        if (remaining <= 0)
          throw new HTTPException(408, {
            message: 'The migration took too long. Split it into smaller migrations.',
          })
        const op = statement.eventTrigger
          ? tx.unsafe(
              'select openstead_management.manage_event_trigger($1::text::jsonb)',
              [JSON.stringify(statement.eventTrigger)],
              { prepare: true }
            )
          : tx.unsafe(statement.sql, [], { prepare: true })
        const timer = setTimeout(() => void op.cancel().catch(() => {}), remaining)
        try {
          for await (const _batch of op.cursor(100)) {
            /* Migration result rows are discarded. */
          }
        } catch (error) {
          if (error instanceof postgres.PostgresError)
            throw new HTTPException(400, { message: 'Migration failed: ' + error.message })
          throw error
        } finally {
          clearTimeout(timer)
        }
      }
      // SQL and its ledger entry share the same transaction; a failed migration is never recorded.
      await tx`insert into supabase_migrations.schema_migrations(version,statements,name,checksum) values(${version},${[body.query]},${body.name ?? null},${checksum})`
      await tx`notify pgrst,'reload schema'`
      return { version, name: body.name, applied: true }
    })
    return c.json(result)
  } catch (error) {
    if (error instanceof postgres.PostgresError && ['55P03', '57014'].includes(error.code))
      throw new HTTPException(409, {
        message: 'The migration could not acquire its locks. Wait for other operations and retry.',
      })
    throw error
  } finally {
    await db.end()
  }
})
