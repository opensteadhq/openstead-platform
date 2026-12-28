import { sql } from './database.ts'
import { overageCost, usageOveragesEnabled } from './quota-pricing.ts'

export function sizeMinuteCost(plan: string, databaseSizes: number[], storageSize: number, periodStart: Date, periodEnd: Date, bucket: Date) {
  const duration = periodEnd.getTime() - periodStart.getTime()
  const covered = Math.max(0, Math.min(bucket.getTime() + 60000, periodEnd.getTime()) - Math.max(bucket.getTime(), periodStart.getTime()))
  const fraction = duration > 0 ? covered / duration : 0
  return {
    DATABASE_SIZE: databaseSizes.reduce((sum, size) => sum + overageCost(plan, 'DATABASE_SIZE', size), 0) * fraction,
    STORAGE_SIZE: overageCost(plan, 'STORAGE_SIZE', storageSize) * fraction,
  }
}

// Bill only observed capacity, at most once per organization per minute.
export async function meterSizeOverages() {
  const accounts = await sql`select organization_id from openstead.billing_accounts where overage_enabled and not spend_cap and subscription_status='active' and period_start<=now() and period_end>now()`
  for (const account of accounts) {
    await sql.begin(async (tx) => {
      await tx`select id from openstead.organizations where id=${account.organization_id} for update`
      const [billing] = await tx`select * from openstead.billing_accounts where organization_id=${account.organization_id} for update`
      if (!billing || !usageOveragesEnabled(billing)) return
      const now = new Date()
      const start = new Date(billing.period_start)
      const end = new Date(billing.period_end)
      if (start > now || end <= now) return
      const bucket = new Date(Math.floor(now.getTime() / 60000) * 60000)
      const samples = await tx`select p.ref,d.quantity::float8 as database_size,s.quantity::float8 as storage_size
        from openstead.projects p
        left join openstead.quota_samples d on d.project_ref=p.ref and d.metric='DATABASE_SIZE' and d.sampled_at>=now()-interval '2 minutes'
        left join openstead.quota_samples s on s.project_ref=p.ref and s.metric='STORAGE_SIZE' and s.sampled_at>=now()-interval '2 minutes'
        where p.organization_id=${account.organization_id} and p.status='ACTIVE_HEALTHY'`
      if (!samples.length || samples.some(s => s.database_size === null || s.storage_size === null)) return
      const added = await tx`insert into openstead.usage_overage_samples(organization_id,bucket) values(${account.organization_id},${bucket}) on conflict do nothing returning bucket`
      if (!added.length) return
      const costs = sizeMinuteCost(billing.plan, samples.map(s => s.database_size), samples.reduce((sum,s) => sum + s.storage_size, 0), start, end, bucket)
      for (const [metric, amount] of Object.entries(costs)) {
        if (amount <= 0) continue
        await tx`insert into openstead.usage_overage_charges(organization_id,period_start,period_end,metric,amount_usd) values(${account.organization_id},${start},${end},${metric},${amount}) on conflict(organization_id,period_start,metric) do update set amount_usd=usage_overage_charges.amount_usd+excluded.amount_usd`
      }
    })
  }
  await sql`delete from openstead.usage_overage_samples where bucket < now()-interval '2 days'`
}
