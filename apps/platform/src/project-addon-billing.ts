import { HTTPException } from 'hono/http-exception'
import type { TransactionSql } from 'postgres'
import { sql } from './database.ts'
import { addonRates, type PaidAddon } from './project-addon-pricing.ts'

export function checkAddonQuote(key: PaidAddon, accepted: string | undefined) {
  if (accepted !== String(addonRates[key].cents))
    throw new HTTPException(409, {
      message: 'Review the current monthly price and confirm the add-on again.',
    })
}

// Bind consent to a specific organization, subscription and resource. A
// replaced resource or transferred project never inherits a previous charge.
export async function acceptAddon(
  tx: TransactionSql,
  ref: string,
  actor: string,
  key: PaidAddon,
  resource: string,
  accepted: string | undefined
) {
  checkAddonQuote(key, accepted)
  const [account] = await tx`select b.organization_id, b.subscription_id
    from openstead.projects p join openstead.billing_accounts b on b.organization_id=p.organization_id
    join openstead.memberships m on m.organization_id=p.organization_id
    where p.ref=${ref} and m.user_id=${actor} and m.role in ('owner','administrator')
    and b.plan in ('pro','team') and b.subscription_status='active'
    and b.subscription_id is not null and b.stripe_customer_id is not null
    and b.period_start<=now() and b.period_end>now() for update of p,m,b`
  if (!account)
    throw new HTTPException(402, {
      message: 'An administrator and an active paid subscription are required for this add-on.',
    })
  const cents = addonRates[key].cents
  await tx`insert into openstead.project_addon_terms(project_ref,organization_id,subscription_id,addon,resource,monthly_cents,actor_id)
    values(${ref},${account.organization_id},${account.subscription_id},${key},${resource},${cents},${actor})
    on conflict(project_ref,addon,resource) do nothing`
  await tx`insert into openstead.audit_events(user_id,organization_id,action,details)
    values(${actor},${account.organization_id},'project.addon_accepted',${tx.json({ project_ref: ref, addon: key, monthly_cents: cents, resource })})`
}

// Like database size overages, only meter observed service. Bill elapsed time
// between consecutive healthy samples, capped at one minute after an outage.
export async function meterProjectAddons(organizationId?: number) {
  const accounts =
    await sql`select distinct organization_id from openstead.project_addon_terms where (${organizationId ?? null}::bigint is null or organization_id=${organizationId ?? null})`
  for (const { organization_id } of accounts) {
    await sql.begin(async (tx) => {
      await tx`select id from openstead.organizations where id=${organization_id} for update`
      const [account] =
        await tx`select * from openstead.billing_accounts where organization_id=${organization_id} for update`
      if (
        !account ||
        account.subscription_status !== 'active' ||
        !['pro', 'team'].includes(account.plan) ||
        !account.stripe_customer_id
      )
        return
      await tx`with samples as (
        select t.*, case
          when t.addon='ci_micro' then p.compute_size='micro' and t.resource=(
            select j.id::text from openstead.project_compute_jobs j where j.project_ref=p.ref and j.status='succeeded' order by j.finished_at desc limit 1)
          when t.addon in ('pitr_7','pitr_14','pitr_28') then exists(
            select 1 from openstead.project_pitr r where r.project_ref=p.ref and r.state='ready' and 'pitr_'||r.retention_days=t.addon)
          when t.addon='log_drain' then exists(
            select 1 from openstead.project_log_drains d where d.project_ref=p.ref and d.token::text=t.resource)
          when t.addon='replica' then exists(
            select 1 from openstead.project_replicas r where r.project_ref=p.ref and r.identifier=t.resource and r.status='ACTIVE_HEALTHY' and r.operation is null)
          else false end as enabled
        from openstead.project_addon_terms t join openstead.projects p on p.ref=t.project_ref and p.organization_id=t.organization_id
        where t.organization_id=${organization_id} and t.subscription_id=${account.subscription_id}
        and p.status='ACTIVE_HEALTHY' and ${account.period_start}::timestamptz<=now() and ${account.period_end}::timestamptz>now()
      ), observed as (
        update openstead.project_addon_terms t set last_sample=now() from samples s
        where t.id=s.id and s.enabled and (s.last_sample is null or s.last_sample < now()-interval '30 seconds')
        returning s.addon,s.monthly_cents,s.last_sample
      )
      insert into openstead.usage_overage_charges(organization_id,period_start,period_end,metric,amount_usd)
      select ${organization_id},${account.period_start},${account.period_end},'ADDON_'||addon,
        sum(monthly_cents * least(60, extract(epoch from now()-greatest(last_sample,${account.period_start}::timestamptz))))
          / (100 * extract(epoch from ${account.period_end}::timestamptz-${account.period_start}::timestamptz))
      from observed where last_sample is not null group by addon
      on conflict(organization_id,period_start,metric) do update set amount_usd=usage_overage_charges.amount_usd+excluded.amount_usd`
    })
  }
}
