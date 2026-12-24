import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { readFile } from 'node:fs/promises'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { branchDatabase } from './project-branch-runtime.ts'

export const projectAdvisors = new Hono<Env>()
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
