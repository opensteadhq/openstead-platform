import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, membership, adminRoles, type Env } from './security.ts'
import { quotaDecision, quotaMetric, quotaPeriod } from './quota-policy.ts'
import { quotaPrices, usageOveragesEnabled } from './quota-pricing.ts'
export const quotaUsageApi = new Hono<Env>()
quotaUsageApi.use('/platform/organizations/*', authenticate)
for (const daily of [false, true])
  quotaUsageApi.get(
    '/platform/organizations/:slug/usage' + (daily ? '/daily' : ''),
    async (c, next) => {
      const org = await membership(c.get('account').id, c.req.param('slug')!, adminRoles)
      if (org.mfa_enforced && !c.get('mfaVerified'))
        throw new HTTPException(403, { message: 'Complete MFA verification.' })
      const q = z
        .object({
          start: z.string().datetime().optional(),
          end: z.string().datetime().optional(),
          project_ref: z
            .string()
            .regex(/^[a-f0-9]{20}$/)
            .optional(),
        })
        .parse(c.req.query())
      const [billing] =
        await sql`select * from openstead.billing_accounts where organization_id=${org.id}`
      const end = q.end ? new Date(q.end) : new Date(),
        start = q.start
          ? new Date(q.start)
          : billing?.period_start &&
              new Date(billing.period_start) <= end &&
              new Date(billing.period_end) > end
            ? new Date(billing.period_start)
            : quotaPeriod(end)
      if (end < start || end.getTime() - start.getTime() > 366 * 86400000)
        throw new HTTPException(400, { message: 'Select a usage range of up to one year.' })
      const cumulative =
        await sql`select u.metric,u.project_ref,p.name,to_char(u.occurred_at at time zone 'UTC','YYYY-MM-DD') as date,sum(u.quantity)::float8 as quantity from openstead.quota_usage_events u left join openstead.projects p on p.ref=u.project_ref where u.organization_id=${org.id} and u.occurred_at>=${start} and u.occurred_at<=${end} and (${q.project_ref ?? null}::text is null or u.project_ref=${q.project_ref ?? null}) group by u.metric,u.project_ref,p.name,date`
      const samples = await sql`select s.metric,s.project_ref,p.name,
        case when s.metric='STORAGE_SIZE' then avg(s.quantity)::float8 else max(s.quantity)::float8 end as quantity,
        case when ${daily} then to_char(s.bucket at time zone 'UTC','YYYY-MM-DD') else '' end as date
        from openstead.quota_sample_history s join openstead.projects p on p.ref=s.project_ref
        where p.organization_id=${org.id} and s.bucket>=date_trunc('hour',${start}::timestamptz) and s.bucket<=${end}
        and (${q.project_ref ?? null}::text is null or s.project_ref=${q.project_ref ?? null})
        group by s.metric,s.project_ref,p.name,date`
      const activeUsers = daily ? [] : await sql`select 'MONTHLY_ACTIVE_USERS' as metric,a.project_ref,p.name,'' as date,count(*)::float8 as quantity
        from openstead.quota_active_users a left join openstead.projects p on p.ref=a.project_ref
        where a.organization_id=${org.id} and a.period_start>=${start} and a.period_start<=${end}
        and (${q.project_ref ?? null}::text is null or a.project_ref=${q.project_ref ?? null})
        group by a.project_ref,p.name`
      const plan = billing?.plan ?? 'free',
        cap = !billing || !usageOveragesEnabled(billing)
      const charges = await sql`select metric,sum(amount_usd)::float8 as amount from openstead.usage_overage_charges where organization_id=${org.id} and period_start>=${start} and period_start<=${end} group by metric`
      const peaks = daily && !q.project_ref ? await sql`select day::text as date,quantity::float8 as quantity from openstead.quota_realtime_daily_peak where organization_id=${org.id} and day>=${start}::date and day<=${end}::date` : []
      const usages = quotaMetric.options.flatMap<Record<string, unknown>>((metric) => {
        if (daily && !q.project_ref && metric === 'REALTIME_PEAK_CONNECTIONS')
          return peaks.map(peak => ({metric, date: peak.date, usage: peak.quantity, usage_original: peak.quantity}))
        const rows = [...cumulative, ...samples.filter(r => daily || r.metric !== 'MONTHLY_ACTIVE_USERS'), ...activeUsers].filter((r) => r.metric === metric)
        const dates = daily ? [...new Set(rows.map((r) => r.date))] : ['']
        return dates.map((date) => {
          const grouped = new Map<string, { project_ref: string; name: string; quantity: number }>()
          for (const row of rows.filter((r) => !daily || r.date === date)) {
            const prior = grouped.get(row.project_ref)
            grouped.set(row.project_ref, {
              project_ref: row.project_ref,
              name: row.name,
              quantity: (prior?.quantity ?? 0) + row.quantity,
            })
          }
          const allocations = [...grouped.values()],
            quantity = allocations.reduce((sum, r) => sum + r.quantity, 0)
          const decision = quotaDecision(plan, cap, metric, quantity),
            unit = quotaPrices[metric].unit
          return {
            metric,
            usage: quantity / unit,
            usage_original: quantity,
            ...(daily
              ? { date }
              : {
                  cost: q.project_ref ? 0 : (charges.find((r) => r.metric === metric)?.amount ?? 0),
                  unit_price_desc: quotaPrices[metric].description,
                  available_in_plan: true,
                  unlimited: false,
                  capped: cap,
                  pricing_strategy: 'UNIT',
                  pricing_per_unit_price: quotaPrices[metric].price,
                  pricing_free_units: decision.limit / unit,
                  project_allocations: allocations.map((r) => ({
                    ref: r.project_ref,
                    name: r.name ?? 'Deleted project',
                    usage: metric === 'DATABASE_SIZE' ? r.quantity : r.quantity / unit,
                  })),
                }),
          }
        })
      })
      // Preserve the existing pipeline accounting response while adding the original usage cards.
      await next()
      if (!c.res.ok) return
      const prior = (await c.res.json()) as { usage_billing_enabled: boolean; usages: unknown[] }
      c.res = Response.json(
        {
          ...prior,
          usage_billing_enabled: !cap,
          usages: [...usages, ...prior.usages],
        },
        { headers: c.res.headers }
      )
    }
  )
