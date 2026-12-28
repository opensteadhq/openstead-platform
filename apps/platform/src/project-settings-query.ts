import { recordProjectActivity } from './project-inactivity.ts'
import { requireQuota } from './quota-worker.ts'
import { ensureEventTriggerManagement } from './project-event-triggers.ts'
import { registerEditorJob, cancelEditorJob } from './sql-editor-jobs.ts'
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
  const statReset = name === 'pg-stat-statements-reset'
  const editorQuery = name === 'sql-editor'
  const cancellation = name === 'cancel-editor-query'
  const executionId =
    editorQuery || cancellation
      ? z.string().uuid().parse(c.req.header('x-openstead-query-id'))
      : undefined
  const graphqlQuery = name === 'graphql-introspection-set' || name === 'pg-graphql-schema-comment'
  const authRead = /^(users-infinite|users-count|user|index-statuses|index-worker-status)$/.test(
    name
  )
  const observabilityRead = [
    'ai-sql-generate-schemas',
    'cache-hit-rates',
    'activity',
    'report-db-query',
    'slow-queries-count',
    'stripe-sync-state',
    'query-performance',
    'query-performance-infinite',
  ].includes(name)
  const metadataRead = name === 'keywords' || name === 'public-buckets-with-select-policies'
  const tableQuery =
    metadataRead ||
    observabilityRead ||
    authRead ||
    graphqlQuery ||
    isTableQuery(name) ||
    key.includes('-infinite_tables')
  const body = z
    .object({
      query: z.string().min(1).max(980000),
      disable_statement_timeout: z.boolean().optional(),
    })
    .strict()
    .parse(await c.req.json())
  if (
    statReset &&
    !/^\s*select\s+(?:extensions\.)?pg_stat_statements_reset\(\)\s*;?\s*$/i.test(body.query)
  )
    throw new HTTPException(400, { message: 'Use the Query Performance reset control.' })
  const reset =
    key === '' &&
    body.query.trim().replace(/;$/, '').toLowerCase() ===
      'alter role authenticator reset pgrst.db_schemas'
  if (
    !readKey.test(key) &&
    !writeKeys.has(key) &&
    !reset &&
    !statReset &&
    !tableQuery &&
    !editorQuery &&
    !cancellation
  )
    throw new HTTPException(503, {
      message: 'This database management query is not configured yet.',
    })
  let queryMode: 'table' | 'objects' | 'editor' = 'table'
  if (editorQuery) queryMode = 'editor'
  else if (
    [
      'toggle-queues-exposure',
      'database-function-create',
      'database-function-update',
      'event-trigger-create',
      'trigger-create',
      'trigger-update-transaction',
    ].includes(name)
  )
    queryMode = 'objects'
  const plan =
    tableQuery || editorQuery
      ? await planTableQuery(body.query, observabilityRead ? 'report' : queryMode)
      : null
  const write = writeKeys.has(key) || reset || statReset || plan?.write === true
  if ((authRead || observabilityRead || metadataRead) && write)
    throw new HTTPException(403, { message: 'This database management query must be read-only.' })
  const p = await projectAccess(
    c.get('account').id,
    c.req.param('ref')!,
    write && !tableQuery && !editorQuery && !cancellation
  )
  if (
    (tableQuery || editorQuery) &&
    write &&
    !['owner', 'administrator', 'developer'].includes(p.role)
  )
    throw new HTTPException(403, { message: 'Your role cannot change database objects or rows.' })
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (
    write &&
    !cancellation &&
    plan?.statements.some(
      (statement) =>
        !/^\s*(?:delete|drop|truncate|vacuum|reindex|grant|revoke|select)\b/i.test(statement.sql)
    )
  )
    await requireQuota(p.ref, 'DATABASE_SIZE')
  if (cancellation) {
    await cancelEditorJob(executionId!, c.get('account').id, p.ref)
    return c.json([{ cancelled: true }])
  }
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
  if (write && ['roles-create', 'roles-update', 'roles-delete'].includes(name)) {
    const admin = postgres({
      host: '127.0.0.1',
      port,
      username: 'openstead_admin',
      password: secret.adminPassword,
      database: 'postgres',
      max: 1,
      connect_timeout: 3,
      connection: { statement_timeout: 5000, lock_timeout: 3000 },
    })
    try {
      await admin`alter role postgres createrole`
    } finally {
      await admin.end()
    }
  }
  if (plan?.statements.some((statement) => statement.eventTrigger))
    await ensureEventTriggerManagement(port, secret.adminPassword)
  const db = postgres({
    host: '127.0.0.1',
    port,
    username: reset || statReset ? 'openstead_admin' : 'postgres',
    password: reset || statReset ? secret.adminPassword : secret.password,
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
      application_name: editorQuery ? 'openstead/sql-editor' : 'openstead/table-editor',
      statement_timeout: editorQuery ? 30000 : 5000,
      lock_timeout: 3000,
      default_transaction_read_only: !write,
    },
  })
  let activeOperation: { cancel: () => Promise<void> } | undefined
  let cancelled = false
  const started = Date.now()
  let status = 'error'
  const unregister = editorQuery
    ? registerEditorJob(executionId!, {
        user: c.get('account').id,
        ref: p.ref,
        cancel: async () => {
          cancelled = true
          await activeOperation?.cancel()
        },
      })
    : () => {}
  const abort = () => {
    cancelled = true
    void activeOperation?.cancel().catch(() => {})
  }
  c.req.raw.signal.addEventListener('abort', abort, { once: true })
  try {
    if (statReset) {
      await db`select extensions.pg_stat_statements_reset()`
      return c.json([])
    }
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
        const deadline = Date.now() + (editorQuery ? 30000 : 15000)
        for (const statement of plan.statements) {
          if (cancelled) throw new HTTPException(409, { message: 'Query cancelled.' })
          if (Date.now() > deadline)
            throw new HTTPException(408, {
              message: 'This table operation took too long. Use a smaller batch and retry.',
            })
          const operation = statement.eventTrigger
            ? tx.unsafe(
                'select openstead_management.manage_event_trigger($1::text::jsonb)',
                [JSON.stringify(statement.eventTrigger)],
                { prepare: true }
              )
            : tx.unsafe(statement.sql, [], { prepare: true })
          activeOperation = operation
          const timer = setTimeout(
            () => {
              void operation.cancel().catch(() => {})
            },
            Math.min(editorQuery ? 30000 : 5000, Math.max(1, deadline - Date.now()))
          )
          try {
            if (editorQuery) {
              rows = []
              for await (const batch of operation.cursor(100)) {
                rows.push(...batch)
                if (rows.length > 10000)
                  throw new HTTPException(413, {
                    message: 'Query returned too many rows. Add a LIMIT of 10000 or less.',
                  })
              }
            } else rows = await operation
          } finally {
            clearTimeout(timer)
            activeOperation = undefined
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
    status = 'success'
    if (editorQuery)
      await recordProjectActivity(p.ref).catch(() => console.error('Could not record project activity.'))
    return c.json(result)
  } catch (error) {
    if (error instanceof HTTPException) throw error
    if ((tableQuery || editorQuery) && error instanceof postgres.PostgresError)
      return c.json({ message: error.message, code: error.code }, 400)
    throw new HTTPException(400, {
      message: write
        ? 'Database settings could not be changed. Check the selected objects and permissions.'
        : 'Database settings could not be read. Retry after checking the project schema.',
    })
  } finally {
    unregister()
    c.req.raw.signal.removeEventListener('abort', abort)
    await db.end()
    if (editorQuery) {
      await sql`insert into openstead.sql_history(project_ref,user_id,query,status,duration_ms) values(${p.ref},${c.get('account').id},${body.query},${cancelled ? 'cancelled' : status},${Date.now() - started})`
      await sql`delete from openstead.sql_history where project_ref=${p.ref} and user_id=${c.get('account').id} and id not in (select id from openstead.sql_history where project_ref=${p.ref} and user_id=${c.get('account').id} order by inserted_at desc limit 100)`
    }
  }
}
