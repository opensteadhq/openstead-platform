import { HTTPException } from 'hono/http-exception'
import type postgres from 'postgres'

export const planEntitlements = {
  free: { price: 0, projects: 1, members: 1, realtimeConnections: 100 },
  pro: { price: 2900, projects: 1, members: 3, realtimeConnections: 500 },
  team: { price: 7900, projects: 2, members: 10, realtimeConnections: 2000 },
} as const
export function entitlements(plan: string | null | undefined) {
  if (!plan || plan === 'free') return planEntitlements.free
  if (plan === 'pro' || plan === 'team') return planEntitlements[plan]
  throw new HTTPException(503, { message: 'This organization needs a configured billing plan.' })
}
export async function requireMemberCapacity(
  tx: postgres.TransactionSql,
  orgId: string | number,
  email?: string
) {
  const [org] =
    await tx`select o.id,coalesce(b.plan,'free') as plan from openstead.organizations o left join openstead.billing_accounts b on b.organization_id=o.id where o.id=${orgId} for update of o`
  const [usage] =
    await tx`select (select count(*) from openstead.memberships where organization_id=${orgId}) + (select count(*) from openstead.invitations where organization_id=${orgId} and expires_at>now() and (${email ?? null}::text is null or email<>${email ?? null})) as quantity`
  if (Number(usage.quantity) >= entitlements(org.plan).members)
    throw new HTTPException(402, {
      message: 'The member limit is reached. Remove an invitation or upgrade the plan.',
    })
}

const connections = new Map<string, number>()
export function reserveRealtimeConnection(orgId: string, plan: string) {
  const limit = entitlements(plan).realtimeConnections
  const count = connections.get(orgId) ?? 0
  if (count >= limit)
    throw new HTTPException(402, { message: 'The Realtime connection limit is reached.' })
  connections.set(orgId, count + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const next = (connections.get(orgId) ?? 1) - 1
    if (next) connections.set(orgId, next)
    else connections.delete(orgId)
  }
}
