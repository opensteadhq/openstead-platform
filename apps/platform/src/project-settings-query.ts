import { isTableQuery, planTableQuery } from './table-query-plan.ts'
import { sql } from './database.ts'
import postgres from 'postgres'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import type { Context } from 'hono'
import type { Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { openRuntimeSecrets } from './project-runtime.ts'
const readKey =
  /^(schemas|authenticator-role-config|default-privileges-state|exposed-tables(?:-\d+)?|exposed-functions(?:-\d+)?|exposed-table-counts|exposed-function-counts|unsafe-entities-in-api|entities-without-rls)$/
const writeKeys = new Set([
  'update-exposed-entities',
  'update-default-privileges',
  'create-and-expose-api-schema',
])
export async function executeSettingsQuery(c: Context<Env>) {
  const key = c.req.query('key') ?? ''
  const name = c.req.query('name') ?? key
  const tableQuery = isTableQuery(name) || key.includes('-infinite_tables')
  const body = z
    .object({
      query: z.string().min(1).max(980000),
      disable_statement_timeout: z.boolean().optional(),
    })
    .strict()
    .parse(await c.req.json())
  const reset =
    key === '' &&
    body.query.trim().replace(/;$/, '').toLowerCase() ===
      'alter role authenticator reset pgrst.db_schemas'
  if (!readKey.test(key) && !writeKeys.has(key) && !reset && !tableQuery)
    throw new HTTPException(503, {
      message: 'This database management query is not configured yet.',
    })
  const plan = tableQuery ? await planTableQuery(body.query) : null
  const write = writeKeys.has(key) || reset || plan?.write === true
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write && !tableQuery)
  if (tableQuery && write && !['owner', 'administrator', 'developer'].includes(p.role))
    throw new HTTPException(403, { message: 'Your role cannot change database objects or rows.' })
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (p.status !== 'ACTIVE_HEALTHY' || !p.runtime_secrets || !p.db_port)
    throw new HTTPException(409, {
      message: 'Resume the project before changing database settings.',
    })
  let port = p.db_port
  const target = c.req.header('x-connection-encrypted')
  if (target && target !== 'openstead-primary:' + p.ref) {
    const match = /^openstead-replica:([a-f0-9]{20})$/.exec(target)
    if (!match)
      throw new HTTPException(400, {
        message: 'Select a database belonging to this Openstead project.',
      })
    if (write)
      throw new HTTPException(409, {
        message: 'Read replicas are read-only. Select the primary database to change settings.',
      })
    const [replica] =
      await sql`select db_port,status from openstead.project_replicas where project_ref=${p.ref} and identifier=${match[1]} and status<>'REMOVED'`
    if (!replica) throw new HTTPException(404, { message: 'Replica not found in this project.' })
    if (replica.status !== 'ACTIVE_HEALTHY' || !replica.db_port)
      throw new HTTPException(409, {
        message: 'Wait for the replica to become healthy before querying it.',
      })
    port = replica.db_port
  }
  const secret = openRuntimeSecrets(p.runtime_secrets)
  const db = postgres({
    host: '127.0.0.1',
    port,
    username: reset ? 'openstead_admin' : 'postgres',
    password: reset ? secret.adminPassword : secret.password,
    database: 'postgres',
    max: 1,
    types: {
      metadataInteger: {
        to: 20,
        from: [20],
        serialize: String,
        parse: (value: string) => (Number.isSafeInteger(Number(value)) ? Number(value) : value),
      },
    },
    connect_timeout: 3,
    connection: {
      statement_timeout: 5000,
      lock_timeout: 3000,
      default_transaction_read_only: !write,
    },
  })
  try {
    if (reset) {
      await db`alter role authenticator reset pgrst.db_schemas`
      await db`notify pgrst,'reload config'`
      await db`notify pgrst,'reload schema'`
      return c.json([])
    }
    const result = await db.begin(async (tx) => {
      if (!write) await tx`select 1`
      // Extended protocol enforces one statement for read-only members. Config writes run as the restricted project owner.
      if (plan) {
        let rows: unknown[] = []
        const deadline = Date.now() + 15000
        for (const statement of plan.statements) {
          if (Date.now() > deadline)
            throw new HTTPException(408, {
              message: 'This table operation took too long. Use a smaller batch and retry.',
            })
          const operation = tx.unsafe(statement.sql, [], { prepare: true })
          const timer = setTimeout(
            () => {
              void operation.cancel().catch(() => {})
            },
            Math.min(5000, Math.max(1, deadline - Date.now()))
          )
          try {
            rows = await operation
          } finally {
            clearTimeout(timer)
          }
        }
        return rows
      }
      const query = tx.unsafe(body.query, [], { prepare: !write })
      const timer = setTimeout(() => {
        void query.cancel()
      }, 5000)
      try {
        return await query
      } finally {
        clearTimeout(timer)
      }
    })
    if (write) await db`notify pgrst,'reload schema'`
    return c.json(result)
  } catch (error) {
    if (error instanceof HTTPException) throw error
    if (tableQuery && error instanceof postgres.PostgresError)
      return c.json({ message: error.message, code: error.code }, 400)
    throw new HTTPException(400, {
      message: write
        ? 'Database settings could not be changed. Check the selected objects and permissions.'
        : 'Database settings could not be read. Retry after checking the project schema.',
    })
  } finally {
    await db.end()
  }
}
