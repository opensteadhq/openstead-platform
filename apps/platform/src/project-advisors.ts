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
  '0004_no_primary_key',
  '0007_policy_exists_rls_disabled',
  '0008_rls_enabled_no_policy',
  '0013_rls_disabled_in_public',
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
