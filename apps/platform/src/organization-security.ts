import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, membership, type Env } from './security.ts'

export const organizationSecurity = new Hono<Env>()
organizationSecurity.use('*', authenticate)

organizationSecurity.get('/:slug/members/mfa/enforcement', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'))
  return c.json({ enforced: org.mfa_enforced })
})

organizationSecurity.patch('/:slug/members/mfa/enforcement', async (c) => {
  const { enforced } = z
    .object({ enforced: z.boolean() })
    .strict()
    .parse(await c.req.json())
  const actor = c.get('account')
  const org = await membership(actor.id, c.req.param('slug'), ['owner'])
  if (!c.get('mfaVerified'))
    throw new HTTPException(403, {
      message: 'Set up MFA and complete verification before changing organization security.',
    })
  await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [owner] = await tx`select 1 from openstead.memberships
      where organization_id=${org.id} and user_id=${actor.id} and role='owner'`
    if (!owner)
      throw new HTTPException(403, { message: 'Only an owner can change organization security.' })
    const [factor] = await tx`select id from auth.mfa_factors
      where user_id=${actor.id} and status='verified' for share`
    if (!factor)
      throw new HTTPException(403, { message: 'Set up MFA before changing organization security.' })
    await tx`update openstead.organizations set mfa_enforced=${enforced} where id=${org.id}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action)
      values(${actor.id},${org.id},${enforced ? 'organization.mfa_enforced' : 'organization.mfa_unenforced'})`
  })
  return c.json({ enforced })
})
