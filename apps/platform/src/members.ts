import { requireMemberCapacity } from './plan-entitlements.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import {
  adminRoles,
  authenticate,
  membership,
  randomToken,
  roleFromId,
  roles,
  tokenHash,
  type Env,
} from './security.ts'
import { sendInvitation } from './mail.ts'
import { changeMemberRole, removeMember } from './membership-policy.ts'

export const members = new Hono<Env>()
members.use('*', authenticate)
const uuid = z.string().uuid()
members.get('/:slug/members/invitations', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'), adminRoles)
  const rows =
    await sql`select id,email,role,created_at,expires_at from openstead.invitations where organization_id=${org.id} and expires_at>now()`
  return c.json({
    invitations: rows.map((i) => ({
      id: Number(i.id),
      invited_email: i.email,
      role_id: roles.find((r) => r.key === i.role)!.id,
      invited_at: i.created_at,
      expires_at: i.expires_at,
    })),
  })
})
members.post('/:slug/members/invitations', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'), adminRoles)
  const body = z
    .object({
      emails: z.array(z.string().trim().email().max(254)).min(1).max(20),
      role_id: z.number().int(),
      role_scoped_projects: z.array(z.string()).max(0).optional(),
      require_sso: z.literal(false).optional(),
    })
    .parse(await c.req.json())
  const role = roleFromId(body.role_id)
  if (org.role !== 'owner' && role === 'owner')
    throw new HTTPException(403, { message: 'Only an owner can invite another owner.' })
  const succeeded: string[] = []
  const failed: { email: string; error: string }[] = []
  for (const email of [...new Set(body.emails.map((e) => e.toLowerCase()))]) {
    try {
      const token = randomToken()
      await sql.begin(async (tx) => {
        await tx`select id from openstead.organizations where id=${org.id} for update`
        const [actor] =
          await tx`select role from openstead.memberships where organization_id=${org.id} and user_id=${c.get('account').id}`
        if (
          !actor ||
          !['owner', 'administrator'].includes(actor.role) ||
          (role === 'owner' && actor.role !== 'owner')
        )
          throw new HTTPException(403, { message: 'Your role no longer permits this invitation.' })
        const exists =
          await tx`select 1 from openstead.memberships m join auth.users u on u.id=m.user_id where m.organization_id=${org.id} and lower(u.email)=${email}`
        if (exists.length)
          throw new HTTPException(409, { message: 'This user is already an organization member.' })
        await requireMemberCapacity(tx, org.id, email)
        await tx`insert into openstead.invitations(organization_id,email,role,token_hash,created_by,expires_at) values(${org.id},${email},${role},${tokenHash(token)},${c.get('account').id},now()+interval '7 days') on conflict(organization_id,email) do update set token_hash=excluded.token_hash,role=excluded.role,created_at=now(),expires_at=excluded.expires_at,created_by=excluded.created_by`
        await sendInvitation(email, org.name, org.slug, token, tx)
        await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${org.id},'organization.invitation.sent',${tx.json({ email, role })})`
      })
      succeeded.push(email)
    } catch (error) {
      failed.push({
        email,
        error:
          error instanceof HTTPException
            ? error.message
            : 'The invitation email could not be sent. Try again.',
      })
    }
  }
  return c.json(
    { succeeded, failed } satisfies {
      succeeded: readonly string[]
      failed: readonly { email: string; error: string }[]
    },
    201
  )
})
members.get('/:slug/members/invitations/:token', async (c) => {
  const [row] =
    await sql`select i.*,o.slug,o.name from openstead.invitations i join openstead.organizations o on o.id=i.organization_id where i.token_hash=${tokenHash(c.req.param('token'))} and o.slug=${c.req.param('slug')}`
  const emailMatch = Boolean(row && row.email === c.get('account').email.toLowerCase())
  return c.json({
    organization_name: row?.name ?? '',
    invite_id: row ? Number(row.id) : undefined,
    token_does_not_exist: !row,
    sso_mismatch: false,
    email_match: emailMatch,
    authorized_user: emailMatch,
    expired_token: Boolean(row && new Date(row.expires_at).getTime() < Date.now()),
  })
})
members.post('/:slug/members/invitations/:token', async (c) => {
  await sql.begin(async (tx) => {
    await tx`select o.id from openstead.organizations o join openstead.invitations i on i.organization_id=o.id where i.token_hash=${tokenHash(c.req.param('token'))} and o.slug=${c.req.param('slug')} for update of o`
    const [invite] =
      await tx`select i.id,i.organization_id,i.email,i.role from openstead.invitations i join openstead.organizations o on o.id=i.organization_id where i.token_hash=${tokenHash(c.req.param('token'))} and o.slug=${c.req.param('slug')} and i.expires_at>now() for update of i`
    if (!invite || invite.email !== c.get('account').email.toLowerCase())
      throw new HTTPException(403, {
        message: 'Use the invited verified email and a current invitation.',
      })
    await requireMemberCapacity(tx, invite.organization_id, invite.email)
    await tx`insert into openstead.memberships(organization_id,user_id,role) values(${invite.organization_id},${c.get('account').id},${invite.role}) on conflict do nothing`
    await tx`delete from openstead.invitations where id=${invite.id}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${invite.organization_id},'organization.invitation.accepted',${tx.json({ user_id: c.get('account').id, role: invite.role })})`
  })
  return c.json({ success: true })
})
members.delete('/:slug/members/invitations/:id', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'), adminRoles)
  const id = z.coerce.number().int().positive().parse(c.req.param('id'))
  await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [actor] =
      await tx`select role from openstead.memberships where organization_id=${org.id} and user_id=${c.get('account').id}`
    if (!actor || !['owner', 'administrator'].includes(actor.role))
      throw new HTTPException(403, {
        message: 'Your role no longer permits cancelling invitations.',
      })
    const removed =
      await tx`delete from openstead.invitations where id=${id} and organization_id=${org.id} returning id`
    if (removed.length)
      await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${org.id},'organization.invitation.cancelled',${tx.json({ invitation_id: id })})`
  })
  return c.json({ success: true })
})
members.put('/:slug/members/:userId/roles/:roleId', async (c) => {
  const targetId = uuid.parse(c.req.param('userId'))
  const org = await membership(c.get('account').id, c.req.param('slug'), adminRoles)
  const expectedRole = roleFromId(z.coerce.number().int().parse(c.req.param('roleId')))
  const body = z
    .object({
      name: z.enum(['Owner', 'Administrator', 'Developer', 'Read-only']),
      role_scoped_projects: z.array(z.string()).max(0),
    })
    .parse(await c.req.json())
  const role = roles.find((r) => r.name === body.name)!.key
  await changeMemberRole({
    organizationId: org.id,
    actorId: c.get('account').id,
    targetId,
    expectedRole,
    role,
  })
  return c.json({ success: true })
})
members.patch('/:slug/members/:userId', async (c) => {
  const targetId = uuid.parse(c.req.param('userId'))
  const org = await membership(c.get('account').id, c.req.param('slug'), adminRoles)
  const body = z
    .object({
      role_id: z.number().int(),
      role_scoped_projects: z.array(z.string()).max(0).optional(),
    })
    .parse(await c.req.json())
  await changeMemberRole({
    organizationId: org.id,
    actorId: c.get('account').id,
    targetId,
    role: roleFromId(body.role_id),
  })
  return c.json({ success: true })
})
members.delete('/:slug/members/:userId/roles/:roleId', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'))
  await removeMember({
    organizationId: org.id,
    actorId: c.get('account').id,
    targetId: uuid.parse(c.req.param('userId')),
    expectedRole: roleFromId(z.coerce.number().int().parse(c.req.param('roleId'))),
  })
  return c.json({ success: true })
})

members.delete('/:slug/members/:userId', async (c) => {
  const targetId = uuid.parse(c.req.param('userId'))
  const org = await membership(c.get('account').id, c.req.param('slug'))
  const [target] = await sql<
    { role: typeof org.role }[]
  >`select role from openstead.memberships where organization_id=${org.id} and user_id=${targetId}`
  if (!target) throw new HTTPException(404, { message: 'Member not found.' })
  await removeMember({
    organizationId: org.id,
    actorId: c.get('account').id,
    targetId,
    expectedRole: target.role,
  })
  return c.json({ success: true })
})
