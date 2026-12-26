import { readPipelineSubscription } from './project-pipeline-billing.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, membership, adminRoles, type Env } from './security.ts'
import { config } from './config.ts'
import { pipelineRates } from './project-pipeline-metering.ts'
export const pipelineUsageApi = new Hono<Env>()
pipelineUsageApi.use('/platform/organizations/*', authenticate)
const range = z.object({
  start: z.string().datetime().optional(),
  end: z.string().datetime().optional(),
  project_ref: z
    .string()
    .regex(/^[a-f0-9]{20}$/)
    .optional(),
})
for (const daily of [false, true])
  pipelineUsageApi.get(
    '/platform/organizations/:slug/usage' + (daily ? '/daily' : ''),
    async (c) => {
      const slug = z.string().min(1).parse(c.req.param('slug'))
      const organization = await membership(c.get('account').id, slug, adminRoles)
      if (organization.mfa_enforced && !c.get('mfaVerified'))
        throw new HTTPException(403, { message: 'Complete MFA verification.' })
      const q = range.parse(c.req.query()),
        end = q.end ? new Date(q.end) : new Date(),
        start = q.start
          ? new Date(q.start)
          : new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1))
      if (end < start || end.getTime() - start.getTime() > 366 * 86400000)
        return c.json({ message: 'Select a usage range of up to one year.' }, 400)
      const [org] = await sql`select id from openstead.organizations where slug=${slug}`
      const rows = daily
        ? await sql`select metric,to_char(occurred_at at time zone 'UTC','YYYY-MM-DD') as date,sum(quantity)::float8 as quantity from openstead.pipeline_usage_events where organization_id=${org.id} and occurred_at>=${start} and occurred_at<${end} and (${q.project_ref ?? null}::text is null or project_ref=${q.project_ref ?? null}) group by metric,date order by date`
        : await sql`select metric,sum(quantity)::float8 as quantity,jsonb_agg(jsonb_build_object('ref',project_ref,'name',name,'quantity',quantity)) as allocations from (select e.metric,e.project_ref,coalesce(p.name,'Deleted project') as name,sum(e.quantity)::float8 as quantity from openstead.pipeline_usage_events e left join openstead.projects p on p.ref=e.project_ref where e.organization_id=${org.id} and e.occurred_at>=${start} and e.occurred_at<${end} and (${q.project_ref ?? null}::text is null or e.project_ref=${q.project_ref ?? null}) group by e.metric,e.project_ref,p.name) aggregated group by metric`
      const [billing] =
        await sql`select enabled from openstead.pipeline_billing_accounts where organization_id=${org.id}`
      const rates =
        config.NODE_ENV === 'production' && billing?.enabled
          ? pipelineRates()
          : { hour: 0, copy: 0, stream: 0 }
      const values = daily
        ? rows
        : ['PIPELINES_PIPELINE', 'PIPELINES_COPY_BACKFILL_DATA', 'PIPELINES_REPLICATED_DATA'].map(
            (metric) =>
              rows.find((r) => r.metric === metric) ?? { metric, quantity: 0, allocations: [] }
          )
      return c.json({
        usage_billing_enabled: Boolean(billing?.enabled),
        usages: values.map((r) => {
          const usage = r.quantity / (r.metric === 'PIPELINES_PIPELINE' ? 3600 : 1e9),
            price =
              r.metric === 'PIPELINES_PIPELINE'
                ? rates.hour
                : r.metric === 'PIPELINES_COPY_BACKFILL_DATA'
                  ? rates.copy
                  : rates.stream
          return {
            metric: r.metric.replace('PIPELINES_', 'ETL_'),
            usage,
            usage_original: r.quantity,
            ...(daily
              ? { date: r.date }
              : {
                  cost: usage * price,
                  unit_price_desc:
                    r.metric === 'PIPELINES_PIPELINE' ? `$${price}/hour` : `$${price}/GB`,
                  available_in_plan: true,
                  unlimited: true,
                  capped: false,
                  pricing_strategy: 'UNIT',
                  pricing_per_unit_price: price,
                  pricing_free_units: 0,
                  project_allocations: (r.allocations ?? []).map(
                    (a: { ref: string; name: string; quantity: number }) => ({
                      ref: a.ref,
                      name: a.name,
                      usage: r.metric === 'PIPELINES_PIPELINE' ? a.quantity / 3600 : a.quantity,
                    })
                  ),
                }),
          }
        }),
      })
    }
  )

// Local organizations have a calendar-month Free subscription, with no payment collection.
pipelineUsageApi.get('/platform/organizations/:slug/billing/subscription', async (c) => {
  const organization = await membership(c.get('account').id, c.req.param('slug'), adminRoles)
  if (organization.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  const now = new Date(),
    start = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000),
    end = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000)
  if (config.NODE_ENV === 'production') {
    const [account] =
      await sql`select stripe_customer_id from openstead.pipeline_billing_accounts where organization_id=${organization.id} and enabled`
    if (!account || !process.env.STRIPE_SECRET_KEY)
      throw new HTTPException(503, {
        message: 'Configure the organization billing customer and subscription first.',
      })
    try {
      return c.json(
        await readPipelineSubscription(account.stripe_customer_id, process.env.STRIPE_SECRET_KEY)
      )
    } catch {
      throw new HTTPException(503, {
        message: 'The organization billing subscription could not be verified.',
      })
    }
  }
  return c.json({
    current_period_start: start,
    current_period_end: end,
    next_invoice_at: end,
    usage_billing_enabled: false,
    plan: { id: 'free', name: 'Free' },
    addons: [],
    project_addons: [],
    payment_method_type: 'none',
    billing_via_partner: false,
  })
})
