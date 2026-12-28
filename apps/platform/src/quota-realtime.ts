import { randomUUID } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import { sql } from './database.ts'
import { quotaDecision, quotaPeriod } from './quota-policy.ts'
import { incrementalOverageCost, usageOveragesEnabled } from './quota-pricing.ts'

export async function reserveMeteredRealtime(ref: string) {
  const id = randomUUID()
  let openedPeriod: Date | undefined
  await sql.begin(async tx => {
    const [p] = await tx`select p.organization_id,coalesce(b.plan,'free') as plan,b.spend_cap,b.overage_enabled,b.subscription_status,b.stripe_customer_id,b.period_start,b.period_end from openstead.projects p join openstead.organizations o on o.id=p.organization_id left join openstead.billing_accounts b on b.organization_id=o.id where p.ref=${ref} for update of o`
    if (!p) throw new HTTPException(404)
    const now = new Date()
    const validPeriod = p.period_start && p.period_end && new Date(p.period_start)<=now && new Date(p.period_end)>now
    const period = validPeriod ? new Date(p.period_start) : quotaPeriod(now)
    openedPeriod = period
    const enabled = validPeriod && usageOveragesEnabled(p)
    await tx`delete from openstead.quota_realtime_leases where organization_id=${p.organization_id} and expires_at<=now()`
    const [count] = await tx`select count(*)::int as n from openstead.quota_realtime_leases where organization_id=${p.organization_id}`
    const quantity = count.n + 1
    const decision = quotaDecision(p.plan,!enabled,'REALTIME_PEAK_CONNECTIONS',quantity)
    if (decision.blocked && quantity > decision.limit) throw new HTTPException(402,{message:'Realtime connection allowance reached.'})
    const [previous] = await tx`select coalesce(sum(quantity),0)::float8 as n from openstead.quota_usage where organization_id=${p.organization_id} and metric='REALTIME_PEAK_CONNECTIONS' and period_start=${period}`
    const added = Math.max(0,quantity-previous.n)
    await tx`insert into openstead.quota_realtime_leases(id,organization_id,project_ref,expires_at) values(${id},${p.organization_id},${ref},now()+interval '30 seconds')`
    await tx`insert into openstead.quota_realtime_daily_peak(organization_id,day,quantity) values(${p.organization_id},(now() at time zone 'UTC')::date,${quantity}) on conflict(organization_id,day) do update set quantity=greatest(quota_realtime_daily_peak.quantity,excluded.quantity)`
    if (!added) return
    await tx`insert into openstead.quota_usage_events(id,organization_id,project_ref,metric,quantity,occurred_at) values(${id},${p.organization_id},${ref},'REALTIME_PEAK_CONNECTIONS',${added},${now})`
    await tx`insert into openstead.quota_usage(organization_id,project_ref,metric,period_start,quantity) values(${p.organization_id},${ref},'REALTIME_PEAK_CONNECTIONS',${period},${added}) on conflict(organization_id,project_ref,metric,period_start) do update set quantity=quota_usage.quantity+excluded.quantity`
    if (enabled) {
      const amount = incrementalOverageCost(p.plan,'REALTIME_PEAK_CONNECTIONS',previous.n,added)
      if (amount>0) await tx`insert into openstead.usage_overage_charges(organization_id,period_start,period_end,metric,amount_usd) values(${p.organization_id},${period},${p.period_end},'REALTIME_PEAK_CONNECTIONS',${amount}) on conflict(organization_id,period_start,metric) do update set amount_usd=usage_overage_charges.amount_usd+excluded.amount_usd`
    }
  })
  return {
    async renew() {
      const rows = await sql`update openstead.quota_realtime_leases l set expires_at=now()+interval '30 seconds'
        where l.id=${id} and l.expires_at>now() and
        coalesce((select case when b.period_start<=now() and b.period_end>now() then b.period_start end from openstead.billing_accounts b where b.organization_id=l.organization_id),date_trunc('month',now() at time zone 'UTC') at time zone 'UTC')=${openedPeriod!}
        returning organization_id`
      if (!rows.length) return false
      await sql`insert into openstead.quota_realtime_daily_peak(organization_id,day,quantity)
        select ${rows[0].organization_id},(now() at time zone 'UTC')::date,count(*) from openstead.quota_realtime_leases where organization_id=${rows[0].organization_id} and expires_at>now()
        on conflict(organization_id,day) do update set quantity=greatest(quota_realtime_daily_peak.quantity,excluded.quantity)`
      return true
    },
    async release() { await sql`delete from openstead.quota_realtime_leases where id=${id}` },
  }
}
