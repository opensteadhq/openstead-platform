import { entitlements } from './plan-entitlements.ts'
import Stripe from 'stripe'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { sql } from './database.ts'
import { COUNTRIES } from '../../studio/components/interfaces/Organization/BillingSettings/BillingCustomerData/BillingAddress.constants.ts'
import { TAX_IDS } from '../../studio/components/interfaces/Organization/BillingSettings/BillingCustomerData/TaxID.constants.ts'

export const tierSchema = z.enum(['free', 'pro', 'team', 'enterprise', 'platform'])
export const addressSchema = z.object({
  country: z.string().refine((v) => COUNTRIES.some((c) => c.code === v), 'Choose a valid country.'),
  line1: z.string().trim().min(1).max(200),
  line2: z
    .string()
    .trim()
    .max(200)
    .nullable()
    .transform((v) => v ?? '')
    .optional(),
  city: z
    .string()
    .trim()
    .max(100)
    .nullable()
    .transform((v) => v ?? '')
    .optional(),
  state: z
    .string()
    .trim()
    .max(100)
    .nullable()
    .transform((v) => v ?? '')
    .optional(),
  postal_code: z
    .string()
    .trim()
    .max(32)
    .nullable()
    .transform((v) => v ?? '')
    .optional(),
})
export const taxSchema = z
  .object({
    type: z.string(),
    value: z.string().trim().min(1).max(64),
    country: z.string().regex(/^[A-Z]{2}$/),
  })
  .superRefine((v, ctx) => {
    if (
      !TAX_IDS.some((t) => t.type === v.type && (t.taxCountryIso2 ?? t.countryIso2) === v.country)
    )
      ctx.addIssue({ code: 'custom', message: 'Choose the tax ID type for your country.' })
  })
export const customerSchema = z
  .object({
    email: z.string().email().max(254).optional(),
    billing_name: z.string().trim().min(1).max(200).optional(),
    additional_emails: z
      .array(z.string().trim().email().max(254))
      .max(10)
      .transform((v) => [...new Set(v)])
      .optional(),
    address: addressSchema.optional(),
    tax_id: taxSchema.optional(),
    clear_tax_id: z.literal(true).optional(),
    indirect_tax_registration_declaration: z.enum(['yes', 'no']).optional(),
    dry_run: z.boolean().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.tax_id && v.clear_tax_id)
      ctx.addIssue({ code: 'custom', message: 'Set or clear the tax ID in one request.' })
    if (v.address && v.tax_id && v.address.country !== v.tax_id.country)
      ctx.addIssue({ code: 'custom', message: 'Choose the tax ID for the billing country.' })
  })
export const cents = (dollars: number) =>
  z
    .number()
    .int()
    .min(1)
    .max(200000)
    .parse(Math.round(dollars * 100))
let cached: { key: string; client: Stripe } | undefined
export function stripeClient() {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key || !/^([rs]k)_(live|test)_/.test(key))
    throw new HTTPException(503, {
      message: 'Billing is not configured. Ask your organization owner to complete billing setup.',
    })
  if (process.env.NODE_ENV === 'production' && !/^([rs]k)_live_/.test(key))
    throw new HTTPException(503, { message: 'Live billing configuration is required.' })
  if (cached?.key === key) return cached.client
  const client = new Stripe(key, {
    timeout: 15000,
    maxNetworkRetries: 2,
    httpClient: Stripe.createFetchHttpClient(),
  })
  cached = { key, client }
  return client
}
export async function billingAccount(orgId: number) {
  await sql`insert into openstead.billing_accounts(organization_id) values(${orgId}) on conflict do nothing`
  const [a] = await sql`select * from openstead.billing_accounts where organization_id=${orgId}`
  return a!
}
export async function ensureCustomer(orgId: number) {
  return sql.begin(async (tx) => {
    const [a] =
      await tx`select b.*,o.slug,o.name,o.billing_email from openstead.billing_accounts b join openstead.organizations o on o.id=b.organization_id where b.organization_id=${orgId} for update`
    if (!a) throw new Error('Billing account is missing.')
    if (a.stripe_customer_id) return String(a.stripe_customer_id)
    const customer = await stripeClient().customers.create(
      {
        name: a.billing_name || a.name,
        email: a.billing_email,
        ...(a.address ? { address: a.address } : {}),
        ...(a.tax_id ? { tax_id_data: [{ type: a.tax_id.type, value: a.tax_id.value }] } : {}),
        metadata: { openstead_organization_id: String(orgId), openstead_slug: a.slug },
      },
      { idempotencyKey: `openstead-customer-${orgId}` }
    )
    await tx`update openstead.billing_accounts set stripe_customer_id=${customer.id} where organization_id=${orgId}`
    return customer.id
  })
}
export async function ownedMethod(id: string, customer: string, allowUnattached = false) {
  const pm = await stripeClient().paymentMethods.retrieve(id)
  const owner = typeof pm.customer === 'string' ? pm.customer : pm.customer?.id
  if (owner !== customer && !(allowUnattached && owner === undefined))
    throw new HTTPException(404, { message: 'Payment method not found for this organization.' })
  return pm
}
export async function planPrices() {
  const ids = z
    .object({ pro: z.string().regex(/^price_/), team: z.string().regex(/^price_/) })
    .safeParse({ pro: process.env.STRIPE_PRICE_PRO, team: process.env.STRIPE_PRICE_TEAM })
  if (!ids.success)
    throw new HTTPException(503, {
      message: 'Paid plans are not configured. Contact the organization owner.',
    })
  return Promise.all(
    Object.entries(ids.data).map(async ([tier, id]) => {
      const p = await stripeClient().prices.retrieve(id)
      if (
        !p.active ||
        p.currency !== 'usd' ||
        p.recurring?.interval !== 'month' ||
        p.recurring.interval_count !== 1 ||
        p.unit_amount !== entitlements(tier).price ||
        p.recurring.usage_type !== 'licensed'
      )
        throw new HTTPException(503, { message: 'The billing plan needs configuration.' })
      return { tier: tierSchema.parse(tier), id: p.id, amount: p.unit_amount }
    })
  )
}
export function invoiceCustomer(invoice: Stripe.Invoice) {
  return typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id
}
export async function syncSubscription(customer: string) {
  const client = stripeClient()
  const [a] =
    await sql`select organization_id from openstead.billing_accounts where stripe_customer_id=${customer}`
  if (!a) return
  const list = await client.subscriptions.list({ customer, status: 'all', limit: 100 })
  const selected = list.data.filter(
    (s) =>
      s.metadata.openstead_organization_id === String(a.organization_id) &&
      !['canceled', 'incomplete_expired'].includes(s.status)
  )
  if (list.has_more || selected.length > 1)
    throw new HTTPException(409, { message: 'More than one billing subscription needs review.' })
  const sub = selected[0],
    prices = sub ? await planPrices() : []
  const tier =
    sub && ['active', 'trialing', 'past_due'].includes(sub.status)
      ? (prices.find((p) => sub.items.data.some((i) => i.price.id === p.id))?.tier ?? 'free')
      : 'free'
  if (sub && tier !== 'free' && sub.metadata.openstead_plan !== tier)
    await client.subscriptions.update(sub.id, { metadata: { openstead_plan: tier } })
  if (sub && tier === 'free' && ['active', 'trialing', 'past_due'].includes(sub.status))
    throw new HTTPException(503, {
      message:
        'The subscription price is not mapped to an Openstead plan. Review billing configuration.',
    })
  await sql`update openstead.billing_accounts set period_start=${sub?.items.data[0] ? new Date(sub.items.data[0].current_period_start * 1000) : null},period_end=${sub?.items.data[0] ? new Date(sub.items.data[0].current_period_end * 1000) : null},subscription_id=${sub?.id ?? null},subscription_status=${sub?.status ?? null},plan=${tier},overage_enabled=case when ${tier}='free' then false else overage_enabled end,spend_cap=case when ${tier}='free' then true else spend_cap end,updated_at=now() where organization_id=${a.organization_id}`
  return sub
}
