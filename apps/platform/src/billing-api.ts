import { usageOveragesEnabled } from './quota-pricing.ts'
import { billingAttempt } from './billing-captcha.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import type { Context } from 'hono'
import { authenticate, membership, adminRoles, type Env } from './security.ts'
import { sql } from './database.ts'
import { config } from './config.ts'
import {
  billingAccount,
  customerSchema,
  ensureCustomer,
  ownedMethod,
  planPrices,
  stripeClient,
  syncSubscription,
} from './billing-stripe.ts'
export const billingApi = new Hono<Env>()
billingApi.use('/platform/organizations/:slug/*', authenticate)
export async function billingAccess(c: Context<Env>, write = false) {
  const org = await membership(
    c.get('account').id,
    c.req.param('slug')!,
    write ? ['owner'] : adminRoles
  )
  if (org.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  await billingAccount(Number(org.id))
  return org
}
billingApi.get('/platform/organizations/:slug/customer', async (c) => {
  const org = await billingAccess(c),
    a = await billingAccount(Number(org.id))
  let balance = 0
  if (a.stripe_customer_id) {
    const customer = await stripeClient().customers.retrieve(a.stripe_customer_id)
    if (customer.deleted)
      throw new HTTPException(409, { message: 'The billing customer is no longer available.' })
    balance = customer.balance
  }
  return c.json({
    email: org.billing_email,
    billing_name: a.billing_name || org.name,
    address: a.address,
    additional_emails: a.additional_emails,
    tax_id: a.tax_id,
    balance,
    prepaid_credits_balance: Math.max(0, -balance),
    billing_via_partner: false,
  })
})
export async function saveBillingProfile(
  orgId: number,
  b: z.infer<typeof customerSchema>,
  userId: string
) {
  await sql.begin(async (tx) => {
    const [a] =
      await tx`select * from openstead.billing_accounts where organization_id=${orgId} for update`
    const address = b.address ?? a.address,
      tax = b.clear_tax_id ? null : (b.tax_id ?? a.tax_id)
    if (tax && address && address.country !== tax.country)
      throw new HTTPException(400, {
        message: 'Update or clear the tax ID when changing the billing country.',
      })
    if (b.dry_run) return
    if (a.stripe_customer_id) {
      const client = stripeClient()
      await client.customers.update(a.stripe_customer_id, {
        ...(b.email ? { email: b.email } : {}),
        ...(b.billing_name ? { name: b.billing_name } : {}),
        ...(b.address ? { address: b.address } : {}),
      })
      if (b.tax_id || b.clear_tax_id) {
        const old = await client.customers.listTaxIds(a.stripe_customer_id, { limit: 100 })
        if (old.has_more)
          throw new HTTPException(409, { message: 'Review existing tax IDs before continuing.' })
        const same = old.data.find((t) => t.type === tax?.type && t.value === tax?.value)
        if (tax && !same)
          await client.customers.createTaxId(a.stripe_customer_id, {
            type: tax.type,
            value: tax.value,
          })
        for (const t of old.data)
          if (!tax || t.id !== same?.id)
            await client.customers.deleteTaxId(a.stripe_customer_id, t.id)
      }
    }
    if (b.email)
      await tx`update openstead.organizations set billing_email=${b.email} where id=${orgId}`
    await tx`update openstead.billing_accounts set billing_name=${b.billing_name ?? a.billing_name},address=${address ? sql.json(address) : null},tax_id=${tax ? sql.json(tax) : null},additional_emails=${b.additional_emails ?? a.additional_emails},indirect_tax_registration_declaration=${b.indirect_tax_registration_declaration ?? a.indirect_tax_registration_declaration},updated_at=now() where organization_id=${orgId}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${userId},${orgId},'billing.profile.updated')`
  })
}
billingApi.put('/platform/organizations/:slug/customer', async (c) => {
  const org = await billingAccess(c, true),
    b = customerSchema.parse(await c.req.json())
  await saveBillingProfile(Number(org.id), b, c.get('account').id)
  return c.json({ success: true })
})
billingApi.get('/platform/organizations/:slug/tax-ids', async (c) => {
  const org = await billingAccess(c)
  return c.json({ tax_id: (await billingAccount(Number(org.id))).tax_id })
})
billingApi.get('/platform/organizations/:slug/payments', async (c) => {
  const org = await billingAccess(c),
    a = await billingAccount(Number(org.id))
  if (!a.stripe_customer_id) return c.json({ defaultPaymentMethodId: null, data: [] })
  const client = stripeClient(),
    customer = await client.customers.retrieve(a.stripe_customer_id)
  if (customer.deleted)
    throw new HTTPException(409, { message: 'The billing customer is no longer available.' })
  const defaultId =
    typeof customer.invoice_settings.default_payment_method === 'string'
      ? customer.invoice_settings.default_payment_method
      : (customer.invoice_settings.default_payment_method?.id ?? null)
  const methods = []
  for await (const p of client.paymentMethods.list({ customer: a.stripe_customer_id, limit: 100 }))
    methods.push({
      id: p.id,
      type: p.type,
      created: p.created,
      card: p.card
        ? {
            brand: p.card.brand,
            last4: p.card.last4,
            exp_month: p.card.exp_month,
            exp_year: p.card.exp_year,
          }
        : undefined,
      is_default: p.id === defaultId,
      has_address: Boolean(p.billing_details.address?.line1),
    })
  return c.json({ defaultPaymentMethodId: defaultId, data: methods })
})
billingApi.post('/platform/organizations/:slug/payments/setup-intent', async (c) => {
  const org = await billingAccess(c, true),
    body = z.object({ hcaptchaToken: z.string().optional() }).parse(await c.req.json())
  await billingAttempt(Number(org.id), 'payment-method', body.hcaptchaToken)
  const customer = await ensureCustomer(Number(org.id))
  const intent = await stripeClient().setupIntents.create({
    customer,
    automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
    usage: 'off_session',
    metadata: { openstead_organization_id: String(org.id) },
  })
  return c.json({
    client_secret: intent.client_secret,
    pending_subscription_flow_enabled_for_creation: true,
  })
})
billingApi.put('/platform/organizations/:slug/payments/default', async (c) => {
  const org = await billingAccess(c, true),
    b = z.object({ payment_method_id: z.string().regex(/^pm_/) }).parse(await c.req.json()),
    customer = await ensureCustomer(Number(org.id))
  await ownedMethod(b.payment_method_id, customer)
  await stripeClient().customers.update(customer, {
    invoice_settings: { default_payment_method: b.payment_method_id },
  })
  const a = await billingAccount(Number(org.id))
  if (a.subscription_id)
    await stripeClient().subscriptions.update(a.subscription_id, {
      default_payment_method: b.payment_method_id,
    })
  return c.json({ success: true })
})
billingApi.delete('/platform/organizations/:slug/payments', async (c) => {
  const org = await billingAccess(c, true),
    b = z.object({ card_id: z.string().regex(/^pm_/) }).parse(await c.req.json()),
    a = await billingAccount(Number(org.id))
  if (!a.stripe_customer_id) throw new HTTPException(404, { message: 'Payment method not found.' })
  await ownedMethod(b.card_id, a.stripe_customer_id)
  const customer = await stripeClient().customers.retrieve(a.stripe_customer_id)
  if (customer.deleted) throw new HTTPException(404, { message: 'Billing customer not found.' })
  const defaultPm = customer.invoice_settings.default_payment_method
  if (
    a.subscription_id &&
    (typeof defaultPm === 'string' ? defaultPm : defaultPm?.id) === b.card_id
  )
    throw new HTTPException(409, {
      message: 'Set another default payment method before removing this one.',
    })
  await stripeClient().paymentMethods.detach(b.card_id)
  return c.json({ success: true })
})
billingApi.post('/platform/organizations/:slug/billing/portal', async (c) => {
  const org = await billingAccess(c, true),
    customer = await ensureCustomer(Number(org.id))
  const session = await stripeClient().billingPortal.sessions.create({
    customer,
    return_url: `${config.SITE_URL}/org/${org.slug}/billing`,
  })
  return c.json({ url: session.url })
})
billingApi.get('/platform/organizations/:slug/billing/plans', async (c) => {
  const org = await billingAccess(c),
    a = await billingAccount(Number(org.id))
  const prices = await planPrices(),
    current = prices.find((p) => p.tier === a.plan)?.amount ?? 0
  return c.json({
    plans: [
      { id: 'free', name: 'Free', price: 0 },
      ...prices.map((p) => ({
        id: p.tier,
        name: p.tier === 'pro' ? 'Pro' : 'Team',
        price: p.amount / 100,
      })),
      { id: 'enterprise', name: 'Enterprise', price: 0 },
    ].map((p) => ({
      ...p,
      is_current: p.id === a.plan,
      change_type: p.id === a.plan ? 'none' : p.price * 100 > current ? 'upgrade' : 'downgrade',
      effective_at:
        p.id === a.plan ? 'none' : p.price * 100 > current ? 'now' : 'end_of_billing_period',
    })),
  })
})
billingApi.get('/platform/organizations/:slug/billing/subscription', async (c) => {
  const org = await billingAccess(c),
    a = await billingAccount(Number(org.id)),
    sub = a.stripe_customer_id ? await syncSubscription(a.stripe_customer_id) : undefined
  const fresh = await billingAccount(Number(org.id)),
    now = new Date(),
    start = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000),
    end = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000)
  const item = sub?.items.data[0]
  return c.json({
    current_period_start: item?.current_period_start ?? start,
    current_period_end: item?.current_period_end ?? end,
    next_invoice_at: item?.current_period_end ?? end,
    usage_billing_enabled: usageOveragesEnabled(fresh),
    plan: {
      id: fresh.plan,
      name: fresh.plan === 'free' ? 'Free' : fresh.plan === 'pro' ? 'Pro' : 'Team',
    },
    addons: [],
    project_addons: [],
    payment_method_type: sub?.default_payment_method ? 'card' : 'none',
    billing_via_partner: false,
    cancel_at_period_end: sub?.cancel_at_period_end ?? false,
    status: sub?.status ?? null,
  })
})
