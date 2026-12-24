import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { providerJson } from './project-pipeline-destinations.ts'

const plan = z.enum(['free', 'pro', 'team', 'enterprise', 'platform'])
const subscriptions = z.object({
  data: z.array(
    z.object({
      customer: z.string(),
      status: z.literal('active'),
      current_period_start: z.number().int().positive(),
      current_period_end: z.number().int().positive(),
      metadata: z.record(z.string()),
      default_payment_method: z.union([z.string(), z.object({ type: z.string() })]).nullable(),
    })
  ),
  has_more: z.boolean(),
})
export async function readPipelineSubscription(customer: string, key: string) {
  const params = new URLSearchParams({
    customer,
    status: 'active',
    limit: '100',
    'expand[]': 'data.default_payment_method',
  })
  const result = subscriptions.parse(
    await providerJson('https://api.stripe.com/v1/subscriptions?' + params, {
      headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': '2024-06-20' },
    })
  )
  const selected = result.data.filter(
    (s) => s.customer === customer && s.metadata.openstead_plan !== undefined
  )
  if (result.has_more || selected.length !== 1)
    throw new HTTPException(503, {
      message: 'Assign one active Openstead subscription to this billing customer.',
    })
  const subscription = selected[0],
    tier = plan.parse(subscription.metadata.openstead_plan)
  if (subscription.current_period_end <= subscription.current_period_start)
    throw new Error('Invalid billing period.')
  return {
    current_period_start: subscription.current_period_start,
    current_period_end: subscription.current_period_end,
    next_invoice_at: subscription.current_period_end,
    usage_billing_enabled: true,
    plan: { id: tier, name: tier[0].toUpperCase() + tier.slice(1) },
    addons: [],
    project_addons: [],
    payment_method_type:
      typeof subscription.default_payment_method === 'object'
        ? (subscription.default_payment_method?.type ?? 'none')
        : 'none',
    billing_via_partner: false,
  }
}
