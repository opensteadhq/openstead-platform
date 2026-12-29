import { reportXPurchase, xEmail } from './x-conversions.ts'
import { checkBillingCaptcha } from './billing-captcha.ts'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { authenticate, membership } from './security.ts'
import { billingApi } from './billing-api.ts'
import {
  addressSchema,
  taxSchema,
  planPrices,
  stripeClient,
  syncSubscription,
} from './billing-stripe.ts'
import { orgResponse } from './organizations.ts'
import { sql } from './database.ts'
billingApi.post('/platform/stripe/setup-intent', authenticate, async (c) => {
  const body = z.object({ hcaptchaToken: z.string().optional() }).parse(await c.req.json())
  await checkBillingCaptcha(body.hcaptchaToken)
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${c.get('account').id}),7323)`
    const [recent] =
      await tx`select count(*)::int as n from openstead.billing_account_attempts where user_id=${c.get('account').id} and created_at>now()-interval '1 hour'`
    if (recent.n >= 10)
      throw new HTTPException(429, {
        message: 'Too many billing setup attempts. Try again in an hour.',
      })
    await tx`insert into openstead.billing_account_attempts(user_id) values(${c.get('account').id})`
  })
  const intent = await stripeClient().setupIntents.create({
    automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
    usage: 'off_session',
    metadata: { openstead_user_id: c.get('account').id },
  })
  return c.json({
    client_secret: intent.client_secret,
    pending_subscription_flow_enabled_for_creation: true,
  })
})
billingApi.post('/platform/organizations/preview-creation', authenticate, async (c) => {
  const b = z
    .object({
      tier: z.enum(['tier_pro', 'tier_team', 'tier_payg']),
      address: addressSchema,
      tax_id: taxSchema.optional(),
    })
    .parse(await c.req.json())
  const price = (await planPrices()).find(
    (p) => p.tier === (b.tier === 'tier_team' ? 'team' : 'pro')
  )!
  const i = await stripeClient().invoices.createPreview({
    automatic_tax: { enabled: true },
    customer_details: { address: b.address },
    subscription_details: { items: [{ price: price.id }] },
  })
  const tax = (i.total_taxes ?? []).reduce((sum, t) => sum + t.amount, 0)
  return c.json({
    currency: i.currency,
    plan_price: price.amount / 100,
    total: i.total / 100,
    tax_status: 'calculated',
    tax: {
      currency: i.currency,
      tax_amount: tax / 100,
      tax_rate_percentage: (tax / price.amount) * 100,
      total_amount_excluding_tax: i.subtotal / 100,
      total_amount_including_tax: i.total / 100,
    },
  })
})
billingApi.post('/platform/organizations/confirm-subscription', authenticate, async (c) => {
  const b = z
    .object({
      payment_intent_id: z.string().regex(/^pi_/),
      xAdsConsent: z.unknown().optional(),
      name: z.string().optional(),
      kind: z.string().optional(),
      size: z.string().optional(),
    })
    .parse(await c.req.json())
  const pi = await stripeClient().paymentIntents.retrieve(b.payment_intent_id),
    customer = typeof pi.customer === 'string' ? pi.customer : pi.customer?.id
  if (!customer) throw new HTTPException(404, { message: 'Payment not found.' })
  const [org] =
    await sql`select o.slug from openstead.billing_accounts a join openstead.organizations o on o.id=a.organization_id join openstead.memberships m on m.organization_id=o.id where a.stripe_customer_id=${customer} and m.user_id=${c.get('account').id} and m.role='owner'`
  if (!org) throw new HTTPException(404, { message: 'Payment not found for your organization.' })
  if (pi.status !== 'succeeded')
    return c.json({ message: 'Payment confirmation is still pending.' }, 202)
  if (!pi.metadata.openstead_credit_order) {
    reportXPurchase(xEmail(c.req.raw, b.xAdsConsent, c.get('account').email), {
      id: pi.id,
      amount: pi.amount_received,
      currency: pi.currency,
    })
  }
  await syncSubscription(customer)
  const fresh = await membership(c.get('account').id, org.slug, ['owner'])
  if (!fresh.billing_plan || fresh.billing_plan === 'free')
    return c.json({ message: 'Subscription confirmation is still pending.' }, 202)
  return c.json(orgResponse(fresh))
})
