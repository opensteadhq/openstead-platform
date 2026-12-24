import { parse } from 'libpg-query'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'

const mutations = new Set([
  'InsertStmt',
  'UpdateStmt',
  'DeleteStmt',
  'MergeStmt',
  'CreateStmt',
  'CreateTableAsStmt',
  'AlterTableStmt',
  'DropStmt',
  'IndexStmt',
  'CreateSeqStmt',
  'AlterSeqStmt',
  'CommentStmt',
  'RenameStmt',
  'TruncateStmt',
  'GrantStmt',
  'AlterObjectSchemaStmt',
  'DoStmt',
  'CreateSchemaStmt',
  'CompositeTypeStmt',
  'CreateEnumStmt',
  'AlterEnumStmt',
  'CreateFunctionStmt',
  'AlterFunctionStmt',
  'ViewStmt',
  'RefreshMatViewStmt',
  'CreatePublicationStmt',
  'AlterPublicationStmt',
  'CreateForeignTableStmt',
  'CreateForeignServerStmt',
  'AlterForeignServerStmt',
  'ImportForeignSchemaStmt',
  'CreatePolicyStmt',
  'AlterPolicyStmt',
  'CreateTrigStmt',
  'CreateEventTrigStmt',
  'AlterEventTrigStmt',
  'CreateExtensionStmt',
  'AlterExtensionStmt',
  'AlterExtensionContentsStmt',
  'CreateRoleStmt',
  'AlterRoleStmt',
  'AlterRoleSetStmt',
  'DropRoleStmt',
  'GrantRoleStmt',
  'intoClause',
  'LockingClause',
])
const treeSchema = z.object({
  stmts: z.array(
    z.object({
      stmt: z.record(z.unknown()),
      stmt_location: z.number().optional(),
      stmt_len: z.number().optional(),
    })
  ),
})
function containsWrite(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsWrite)
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(([key, child]) => {
    if (mutations.has(key)) return true
    if (key === 'FuncCall') {
      const call = z
        .object({ funcname: z.array(z.object({ String: z.object({ sval: z.string() }) })) })
        .safeParse(child)
      if (call.success) {
        const parts = call.data.funcname.map((part) => part.String.sval)
        const schema = parts.length > 1 ? parts.at(-2) : undefined
        const fn = parts.at(-1)!
        if (schema === 'cron') return true
        if (schema === 'pgmq' && !['list_queues', 'metrics', 'metrics_all'].includes(fn))
          return true
        if (schema === 'net') return true
      }
      if (
        call.success &&
        ['setval', 'nextval', 'create_secret', 'update_secret'].includes(
          call.data.funcname.at(-1)?.String.sval ?? ''
        )
      )
        return true
    }
    return containsWrite(child)
  })
}
const wrapperQueries = new Set([
  'cron-job-run-details-page-count',
  'cron-job-run-details-delete-by-ctid',
  'cron-job',
  'cron-jobs',
  'cron-jobs-count',
  'cron-jobs-minimal',
  'database-cron-job-create',
  'database-cron-jobs-toggle',
  'database-cron-jobs-delete',
  'database-cron-jobs-runs-infinite',
  'database-cron-jobs-count-estimate',
  'database-cron-timezone',
  'schedule-clean-up',
  'list-queues',
  'database-queue-messages-infinite',
  'database-queue-messages-delete',
  'database-queue-messages-read',
  'database-queue-messages-archive',
  'database-queue-messages-send',
  'database-queues-create',
  'database-queues-purge',
  'database-queues-delete',
  'database-queues-metrics-precise',
  'database-queues-metrics-estimate',
  'queues-postgrest-expose',
  'toggle-queues-exposure',
  'fdws',
  'create-fdw',
  'update-fdw',
  'delete-fdw',
  'fdw-import-foreign-schema',
  'vault-secrets',
  'vault-secret-create',
  'vault-secret-update',
  'vault-secret-delete',
  'vault-secret-decrypted-value',
  'decrypt-secret',
])
export const isTableQuery = (name: string) =>
  wrapperQueries.has(name) ||
  /^(?:tables?(?:-|$)|column-|schema-|table-row|table-rows|operation-queue-save$|get-cell-value$|row-large-values$|primary-keys$|drop-constraint$|foreign-keys?(?:-|$)|sequences-update-batch|database-roles$|enumerated-types?$|enumerated-type-(?:create|update|delete)$|types$|entity-types$|entities-by-ids$|partition-(?:info|count)$|preflight-check$|policies$|database-functions$|database-function-(?:create|update)$|functions-delete$|indexes$|index-(?:create|delete)$|publications$|publication-(?:create|update)$|view-(?:definition|delete)$|materialized-view-delete$|fdw-drop-foreign-table$|entity-search$|database-policy-(?:create|update)$|policy-delete$|roles-(?:create|update|delete)$|triggers$|trigger-(?:create|update|update-transaction|delete)$|database-event-triggers$|event-trigger-(?:create|delete)$|database-extensions$|extension-(?:create|delete)$)/.test(
    name
  )
export async function planTableQuery(
  query: string,
  mode: 'table' | 'objects' | 'editor' | 'report' = 'table'
) {
  let tree: z.infer<typeof treeSchema>
  try {
    tree = treeSchema.parse(await parse(query))
  } catch {
    throw new HTTPException(400, {
      message: 'The database query has invalid SQL. Check its syntax and try again.',
    })
  }
  const bytes = Buffer.from(query)
  const statements: { sql: string; write: boolean; eventTrigger?: EventTriggerOperation }[] = []
  for (const item of tree.stmts) {
    const kind = Object.keys(item.stmt)[0]
    if (kind === 'TransactionStmt') {
      const transaction = z
        .object({ kind: z.enum(['TRANS_STMT_BEGIN', 'TRANS_STMT_COMMIT']) })
        .safeParse(item.stmt.TransactionStmt)
      if (!transaction.success)
        throw new HTTPException(400, {
          message: 'Transaction control is unavailable in table operations.',
        })
      continue
    }
    if (kind === 'CreateFunctionStmt' && mode === 'table') {
      const helper = z
        .object({
          funcname: z.tuple([
            z.object({ String: z.object({ sval: z.literal('pg_temp') }) }),
            z.object({
              String: z.object({
                sval: z.enum(['count_estimate', 'pg_get_coldef', 'pg_get_tabledef']),
              }),
            }),
          ]),
        })
        .safeParse(item.stmt.CreateFunctionStmt)
      if (!helper.success)
        throw new HTTPException(400, {
          message: 'Only the temporary catalog helpers are supported in table operations.',
        })
    }
    if (kind === 'VariableSetStmt' && mode === 'report') {
      const search = z
        .object({
          name: z.literal('search_path'),
          kind: z.literal('VAR_SET_VALUE'),
          args: z.tuple([
            z.object({ A_Const: z.object({ sval: z.object({ sval: z.literal('public') }) }) }),
            z.object({ A_Const: z.object({ sval: z.object({ sval: z.literal('extensions') }) }) }),
          ]),
        })
        .safeParse(item.stmt.VariableSetStmt)
      if (search.success) {
        statements.push({ sql: 'set local search_path to public, extensions', write: false })
        continue
      }
    }
    if (kind === 'VariableSetStmt') {
      const setting = z
        .object({ name: z.literal('role'), is_local: z.literal(true) })
        .safeParse(item.stmt.VariableSetStmt)
      if (!setting.success)
        throw new HTTPException(400, {
          message: 'Only local role selection is allowed in table operations.',
        })
    } else if (
      (mode !== 'editor' &&
        kind !== 'SelectStmt' &&
        kind !== 'ExplainStmt' &&
        !mutations.has(kind)) ||
      ['CopyStmt', 'LoadStmt', 'AlterSystemStmt', 'CreatedbStmt', 'DropdbStmt'].includes(kind)
    ) {
      throw new HTTPException(400, {
        message: 'This statement is unavailable in table operations.',
      })
    }
    const start = item.stmt_location ?? 0
    statements.push({
      eventTrigger: eventTriggerOperation(item.stmt),
      sql: bytes.subarray(start, item.stmt_len ? start + item.stmt_len : bytes.length).toString(),
      write:
        containsWrite(item.stmt) ||
        (mode === 'editor' &&
          !['SelectStmt', 'ExplainStmt', 'VariableSetStmt', 'VariableShowStmt'].includes(kind)),
    })
  }
  if (statements.length > 250)
    throw new HTTPException(400, {
      message: 'Too many statements. Split this operation into smaller batches.',
    })
  return { statements, write: statements.some((s) => s.write) }
}

const pgString = z.object({ String: z.object({ sval: z.string().min(1) }) })
export type EventTriggerOperation = {
  kind: 'create' | 'drop' | 'alter'
  name: string
  event?: string
  schema?: string
  function?: string
  tags?: string[]
  missing?: boolean
  enabled?: string
}
function eventTriggerOperation(stmt: Record<string, unknown>): EventTriggerOperation | undefined {
  if (stmt.CreateEventTrigStmt) {
    const op = z
      .object({
        trigname: z.string(),
        eventname: z.enum(['ddl_command_start', 'ddl_command_end', 'sql_drop', 'table_rewrite']),
        funcname: z.array(pgString).min(1).max(2),
        whenclause: z
          .array(
            z.object({
              DefElem: z.object({
                defname: z.literal('tag'),
                arg: z.object({ List: z.object({ items: z.array(pgString).max(250) }) }),
              }),
            })
          )
          .optional(),
      })
      .parse(stmt.CreateEventTrigStmt)
    return {
      kind: 'create',
      name: op.trigname,
      event: op.eventname,
      schema: op.funcname.length === 2 ? op.funcname[0].String.sval : 'public',
      function: op.funcname.at(-1)!.String.sval,
      tags: op.whenclause?.flatMap((c) => c.DefElem.arg.List.items.map((i) => i.String.sval)) ?? [],
    }
  }
  if (stmt.AlterEventTrigStmt) {
    const op = z
      .object({ trigname: z.string(), tgenabled: z.enum(['D', 'O', 'A', 'R']) })
      .parse(stmt.AlterEventTrigStmt)
    return { kind: 'alter', name: op.trigname, enabled: op.tgenabled }
  }
  const drop = z
    .object({
      removeType: z.literal('OBJECT_EVENT_TRIGGER'),
      objects: z.array(pgString).length(1),
      missing_ok: z.boolean().optional(),
      behavior: z.literal('DROP_RESTRICT'),
    })
    .safeParse(stmt.DropStmt)
  if (drop.success)
    return {
      kind: 'drop',
      name: drop.data.objects[0].String.sval,
      missing: drop.data.missing_ok ?? false,
    }
}
