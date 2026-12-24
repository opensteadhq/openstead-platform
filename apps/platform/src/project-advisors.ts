import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { branchDatabase } from './project-branch-runtime.ts'

export const projectAdvisors = new Hono<Env>()
const exceptionPath = '/platform/projects/:ref/notifications/advisor/exceptions'
async function authorize(c: Parameters<typeof authenticate>[0], write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  return p
}
projectAdvisors.get(exceptionPath, authenticate, async (c) => {
  const p = await authorize(c)
  return c.json({
    exceptions:
      await sql`select * from openstead.advisor_exceptions where project_ref=${p.ref} order by inserted_at`,
  })
})
projectAdvisors.post(exceptionPath, authenticate, async (c) => {
  const p = await authorize(c, true)
  const body = z
    .object({
      exceptions: z
        .array(
          z
            .object({
              lint_category: z.enum(['SECURITY', 'PERFORMANCE']).optional(),
              lint_name: z.string().min(1).max(100).optional(),
              lint_metadata: z.record(z.unknown()).optional(),
              assigned_to: z.string().uuid().optional(),
              is_disabled: z.boolean(),
              note: z.string().max(4000).optional(),
            })
            .strict()
        )
        .min(1)
        .max(100),
    })
    .strict()
    .parse(await c.req.json())
  const result = await sql.begin(async (tx) => {
    const rows = []
    for (const e of body.exceptions) {
      if (!e.lint_category && !e.lint_name)
        throw new HTTPException(400, { message: 'Choose a rule or category.' })
      if (
        e.assigned_to &&
        !(
          await tx`select 1 from openstead.memberships where organization_id=${p.organization_id} and user_id=${e.assigned_to}`
        ).length
      )
        throw new HTTPException(400, { message: 'Choose a member of this organization.' })
      const [row] =
        await tx`insert into openstead.advisor_exceptions(project_ref,lint_category,lint_name,lint_metadata,assigned_to,last_updated_by,is_disabled,note) values(${p.ref},${e.lint_category ?? null},${e.lint_name ?? null},${e.lint_metadata ? tx.json(e.lint_metadata) : null},${e.assigned_to ?? null},${c.get('account').id},${e.is_disabled},${e.note ?? null}) returning *`
      rows.push(row)
    }
    return rows
  })
  return c.json({ exceptions: result }, 201)
})
projectAdvisors.delete(exceptionPath, authenticate, async (c) => {
  const p = await authorize(c, true),
    ids = z
      .array(z.string().uuid())
      .min(1)
      .max(100)
      .parse((c.req.query('ids') ?? '').split(','))
  await sql`delete from openstead.advisor_exceptions where project_ref=${p.ref} and id in ${sql(ids)}`
  return c.json({})
})
const rules = [
  '0001_unindexed_foreign_keys',
  '0002_auth_users_exposed',
  '0003_auth_rls_initplan',
  '0004_no_primary_key',
  '0005_unused_index',
  '0006_multiple_permissive_policies',
  '0007_policy_exists_rls_disabled',
  '0008_rls_enabled_no_policy',
  '0009_duplicate_index',
  '0010_security_definer_view',
  '0011_function_search_path_mutable',
  '0013_rls_disabled_in_public',
  '0014_extension_in_public',
  '0015_rls_references_user_metadata',
  '0016_materialized_view_in_api',
  '0017_foreign_table_in_api',
  '0018_unsupported_reg_types',
  '0019_insecure_queue_exposed_in_api',
  '0020_table_bloat',
  '0021_fkey_to_auth_unique',
  '0022_extension_versions_outdated',
  '0023_sensitive_columns_exposed',
  '0024_rls_policy_always_true',
  '0025_public_bucket_allows_listing',
  '0026_pg_graphql_anon_table_exposed',
  '0027_pg_graphql_authenticated_table_exposed',
  '0028_anon_security_definer_function_executable',
  '0029_authenticated_security_definer_function_executable',
  '0030_autovacuum_disabled',
  '0031_anon_dynamic_sql_function_executable',
  '0032_authenticated_dynamic_sql_function_executable',
]
projectAdvisors.get('/platform/projects/:ref/run-lints', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (p.status !== 'ACTIVE_HEALTHY')
    throw new HTTPException(409, { message: 'Wait for the project database to be ready.' })
  const db = branchDatabase(p)
  try {
    return c.json(
      await db.begin(async (tx) => {
        await tx`set transaction read only`
        const settings =
          await tx`select unnest(setconfig) as value from pg_db_role_setting where setrole=(select oid from pg_roles where rolname='authenticator')`
        const exposed = String(
          settings.find((r) => String(r.value).startsWith('pgrst.db_schemas='))?.value ??
            'pgrst.db_schemas=public'
        ).slice('pgrst.db_schemas='.length)
        await tx`select set_config('pgrst.db_schemas',${exposed},true)`
        const result = []
        for (const rule of rules) {
          const query = await readFile(
            new URL('../runtime/advisors/' + rule + '.sql', import.meta.url),
            'utf8'
          )
          const rows = await tx.unsafe(query)
          result.push(
            ...rows.map((row) => ({
              ...row,
              remediation: String(row.remediation).replace(
                'https://supabase.com/docs',
                'https://openstead.tech/docs'
              ),
            }))
          )
        }
        return result
      })
    )
  } finally {
    await db.end()
  }
})
