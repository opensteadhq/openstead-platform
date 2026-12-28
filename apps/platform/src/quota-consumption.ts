import { randomUUID } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { incrementalOverageCost, usageOveragesEnabled } from './quota-pricing.ts'
import { quotaDecision, quotaPeriod } from './quota-policy.ts'

export async function consumeQuota(
  ref: string,
  metric: 'EGRESS' | 'CACHED_EGRESS' | 'FUNCTION_EXECUTION_DURATION' | 'FUNCTION_INVOCATIONS' | 'AUTH_EMAILS' | 'REALTIME_MESSAGES',
  quantity: number,
  id: string = randomUUID(),
  observedAt?: Date
) {
  z.number().int().nonnegative().safe().parse(quantity)
  if (!quantity) return
  await sql.begin(async (tx) => {
    const [p] =
      await tx`select p.organization_id,b.period_start,b.period_end,coalesce(b.plan,'free') as plan,coalesce(b.spend_cap,true) as spend_cap,b.overage_enabled,b.overage_enabled_at,b.subscription_status,b.stripe_customer_id from openstead.projects p join openstead.organizations o on o.id=p.organization_id left join openstead.billing_accounts b on b.organization_id=o.id where p.ref=${ref} and p.status<>'REMOVED' for update of o`
    if (!p) throw new HTTPException(404, { message: 'Project not found.' })
    const [duplicate] =
      await tx`select project_ref,metric,quantity from openstead.quota_usage_events where id=${id}`
    if (duplicate) {
      if (
        duplicate.project_ref !== ref ||
        duplicate.metric !== metric ||
        Number(duplicate.quantity) !== quantity
      )
        throw new Error('Usage event does not match its original allocation.')
      return
    }
    const now = new Date(),
      at = observedAt ?? now,
      period =
        p.period_start && new Date(p.period_start) <= at && new Date(p.period_end) > at
          ? new Date(p.period_start)
          : quotaPeriod(at)
    const [usage] =
      await tx`select coalesce(sum(quantity),0)::float8 as quantity from openstead.quota_usage where organization_id=${p.organization_id} and metric=${metric} and period_start=${period}`
    const enabled = usageOveragesEnabled(p) && p.period_start && p.period_end && new Date(p.period_end) > now && new Date(p.period_start) <= at && new Date(p.period_end) > at && (!observedAt || (p.overage_enabled_at && new Date(p.overage_enabled_at) <= at))
    const state = quotaDecision(p.plan, !enabled, metric, Number(usage.quantity) + quantity)
    if (!observedAt && metric !== 'FUNCTION_EXECUTION_DURATION' && state.blocked && Number(usage.quantity) + quantity > state.limit)
      throw new HTTPException(402, {
        message: 'The usage limit is reached. Review usage or update the billing plan.',
      })
    if (enabled) {
      const amount = incrementalOverageCost(p.plan, metric, Number(usage.quantity), quantity)
      if (amount > 0)
        await tx`insert into openstead.usage_overage_charges(organization_id,period_start,period_end,metric,amount_usd) values(${p.organization_id},${period},${p.period_end},${metric},${amount}) on conflict(organization_id,period_start,metric) do update set amount_usd=usage_overage_charges.amount_usd+excluded.amount_usd`
    }
    await tx`insert into openstead.quota_usage_events(id,organization_id,project_ref,metric,quantity,occurred_at) values(${id},${p.organization_id},${ref},${metric},${quantity},${at})`
    await tx`insert into openstead.quota_usage(organization_id,project_ref,metric,period_start,quantity) values(${p.organization_id},${ref},${metric},${period},${quantity}) on conflict(organization_id,project_ref,metric,period_start) do update set quantity=quota_usage.quantity+excluded.quantity,updated_at=now()`
  })
}
