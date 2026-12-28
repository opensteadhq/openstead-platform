import { HTTPException } from 'hono/http-exception'
import { sql } from './database.ts'
import { incrementalOverageCost, usageOveragesEnabled } from './quota-pricing.ts'
import { quotaDecision, quotaPeriod } from './quota-policy.ts'
import { z } from 'zod'

export async function admitActiveUser(ref: string, userId: string) {
  z.string().uuid().parse(userId)
  await sql.begin(async (tx) => {
    const [p] =
      await tx`select p.organization_id,b.period_start,b.period_end,coalesce(b.plan,'free') as plan,coalesce(b.spend_cap,true) as spend_cap,b.overage_enabled,b.subscription_status,b.stripe_customer_id from openstead.projects p join openstead.organizations o on o.id=p.organization_id left join openstead.billing_accounts b on b.organization_id=o.id where p.ref=${ref} and p.status='ACTIVE_HEALTHY' for update of o`
    if (!p) throw new HTTPException(503, { message: 'Project Auth is unavailable.' })
    const now = new Date()
    const period =
      p.period_start && new Date(p.period_start) <= now && new Date(p.period_end) > now
        ? new Date(p.period_start)
        : quotaPeriod(now)
    const existing =
      await tx`select 1 from openstead.quota_active_users where organization_id=${p.organization_id} and project_ref=${ref} and user_id=${userId} and period_start=${period}`
    if (existing.length) return
    const [usage] =
      await tx`select count(*)::int as quantity from openstead.quota_active_users where organization_id=${p.organization_id} and period_start=${period}`
    const enabled = usageOveragesEnabled(p) && p.period_start && p.period_end && new Date(p.period_end) > now && new Date(p.period_start) <= now
    if (quotaDecision(p.plan, !enabled, 'MONTHLY_ACTIVE_USERS', usage.quantity).blocked)
      throw new HTTPException(402, {
        message: 'The monthly active user limit is reached. Upgrade the plan to admit more users.',
      })
    if (enabled) {
      const amount = incrementalOverageCost(p.plan, 'MONTHLY_ACTIVE_USERS', Number(usage.quantity), 1)
      if (amount > 0)
        await tx`insert into openstead.usage_overage_charges(organization_id,period_start,period_end,metric,amount_usd) values(${p.organization_id},${period},${p.period_end},'MONTHLY_ACTIVE_USERS',${amount}) on conflict(organization_id,period_start,metric) do update set amount_usd=usage_overage_charges.amount_usd+excluded.amount_usd`
    }
    await tx`insert into openstead.quota_active_users(organization_id,project_ref,user_id,period_start) values(${p.organization_id},${ref},${userId},${period}) on conflict do nothing`
  })
}

export function issuedAuthUser(responseBody: unknown, location: string | null) {
  const body = z
    .object({
      access_token: z.string().optional(),
      user: z.object({ id: z.string().uuid() }).optional(),
    })
    .passthrough()
    .safeParse(responseBody)
  let token = body.success ? body.data.access_token : undefined
  if (!token && location)
    token =
      new URLSearchParams(new URL(location, 'https://auth.invalid').hash.slice(1)).get(
        'access_token'
      ) ?? undefined
  if (!token) return undefined
  if (body.success && body.data.user) return body.data.user.id
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
    return z.string().uuid().parse(payload.sub)
  } catch {
    throw new HTTPException(502, { message: 'Auth returned an invalid session.' })
  }
}
