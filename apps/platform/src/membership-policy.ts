import { HTTPException } from 'hono/http-exception'
import { sql } from './database.ts'
import type { Role } from './security.ts'

type Change = { organizationId: number; actorId: string; targetId: string; expectedRole?: Role }

export async function changeMemberRole(change: Change & { role: Role }) {
  await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${change.organizationId} for update`
    const [actor] = await tx<
      { role: Role }[]
    >`select role from openstead.memberships where organization_id=${change.organizationId} and user_id=${change.actorId}`
    const [target] = await tx<
      { role: Role }[]
    >`select role from openstead.memberships where organization_id=${change.organizationId} and user_id=${change.targetId}`
    if (!actor || !['owner', 'administrator'].includes(actor.role))
      throw new HTTPException(403, { message: 'You do not have permission to manage members.' })
    if (!target || (change.expectedRole && target.role !== change.expectedRole))
      throw new HTTPException(409, {
        message: 'The member role has changed. Refresh and try again.',
      })
    if (actor.role !== 'owner' && (target.role === 'owner' || change.role === 'owner'))
      throw new HTTPException(403, { message: 'Only an owner can manage another owner.' })
    const owners =
      await tx`select user_id from openstead.memberships where organization_id=${change.organizationId} and role='owner'`
    if (target.role === 'owner' && change.role !== 'owner' && owners.length === 1)
      throw new HTTPException(409, { message: 'The organization must retain at least one owner.' })
    await tx`update openstead.memberships set role=${change.role} where organization_id=${change.organizationId} and user_id=${change.targetId}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${change.actorId},${change.organizationId},${change.role === 'owner' ? 'organization.owner_promoted' : 'organization.member_role_updated'},${tx.json({ user_id: change.targetId, previous_role: target.role, role: change.role })})`
  })
}

export async function removeMember(change: Change & { expectedRole: Role }) {
  await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${change.organizationId} for update`
    const [actor] = await tx<
      { role: Role }[]
    >`select role from openstead.memberships where organization_id=${change.organizationId} and user_id=${change.actorId}`
    const [target] = await tx<
      { role: Role }[]
    >`select role from openstead.memberships where organization_id=${change.organizationId} and user_id=${change.targetId}`
    if (
      !actor ||
      (change.actorId !== change.targetId && !['owner', 'administrator'].includes(actor.role))
    )
      throw new HTTPException(403, { message: 'You do not have permission to remove this member.' })
    if (!target || target.role !== change.expectedRole)
      throw new HTTPException(409, {
        message: 'The member role has changed. Refresh and try again.',
      })
    if (target.role === 'owner' && actor.role !== 'owner')
      throw new HTTPException(403, { message: 'Only an owner can remove another owner.' })
    const owners =
      await tx`select user_id from openstead.memberships where organization_id=${change.organizationId} and role='owner'`
    if (target.role === 'owner' && owners.length === 1)
      throw new HTTPException(409, { message: 'The organization must retain at least one owner.' })
    await tx`delete from openstead.memberships where organization_id=${change.organizationId} and user_id=${change.targetId}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${change.actorId},${change.organizationId},'organization.member_removed',${tx.json({ user_id: change.targetId, role: target.role })})`
  })
}
