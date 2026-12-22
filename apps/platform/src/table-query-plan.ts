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
  'CreatePolicyStmt',
  'AlterPolicyStmt',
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
      if (
        call.success &&
        ['setval', 'nextval'].includes(call.data.funcname.at(-1)?.String.sval ?? '')
      )
        return true
    }
    return containsWrite(child)
  })
}
export const isTableQuery = (name: string) =>
  /^(?:tables?(?:-|$)|column-|schema-|table-row|table-rows|operation-queue-save$|get-cell-value$|row-large-values$|primary-keys$|drop-constraint$|foreign-keys?(?:-|$)|sequences-update-batch|database-roles$|enumerated-types?$|enumerated-type-(?:create|update|delete)$|types$|entity-types$|entities-by-ids$|partition-(?:info|count)$|preflight-check$|policies$|database-functions$|database-function-(?:create|update)$|functions-delete$|indexes$|index-(?:create|delete)$|publications$|publication-(?:create|update)$|view-(?:definition|delete)$|materialized-view-delete$|fdw-drop-foreign-table$|entity-search$|database-policy-(?:create|update)$|policy-delete$|roles-(?:create|update|delete)$)/.test(
    name
  )
export async function planTableQuery(
  query: string,
  mode: 'table' | 'objects' | 'editor' = 'table'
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
  const statements: { sql: string; write: boolean }[] = []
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
