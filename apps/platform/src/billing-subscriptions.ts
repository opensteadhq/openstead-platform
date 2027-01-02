import { campaignsEnabled, discount, previewCredit } from './campaign.ts'
import { reportXPurchase, xEmail } from './x-conversions.ts'
import { entitlements } from './plan-entitlements.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { billingApi, billingAccess, saveBillingProfile } from './billing-api.ts'
import {
  addressSchema,
  taxSchema,
  billingAccount,
  ensureCustomer,
  ownedMethod,
  planPrices,
  stripeClient,
  syncSubscription,
} from './billing-stripe.ts'
import { sql } from './database.ts'
import { config } from './config.ts'
const change = z.object({
  expected_promo_cents: z.number().int().nonnegative().optional(),
  tier: z.enum(['tier_free', 'tier_pro', 'tier_team', 'tier_payg']),
  payment_method: z.string().regex(/^pm_/).optional(),
  address: addressSchema.optional(),
  tax_id: taxSchema.optional(),
  billing_name: z.string().trim().min(1).max(200).optional(),
})
const normalized = (tier: string) =>
  tier === 'tier_free' ? 'free' : tier === 'tier_team' ? 'team' : 'pro'
billingApi.post('/platform/organizations/:slug/billing/subscription/preview', async (c) => {
  const org = await billingAccess(c),
    b = change.parse(await c.req.json()),
    a = await billingAccount(Number(org.id)),
    prices = await planPrices(),
    tier = normalized(b.tier)
  const next = prices.find((p) => p.tier === tier),
    old = prices.find((p) => p.tier === a.plan),
    up = (next?.amount ?? 0) > (old?.amount ?? 0)
  const sub = a.stripe_customer_id ? await syncSubscription(a.stripe_customer_id) : undefined
  const currentItem = sub?.items.data[0]
  const promotion = campaignsEnabled() && next && up && !sub && tier === 'pro' && a.stripe_customer_id
    ? await previewCredit(sql, stripeClient(), a.stripe_customer_id, next.amount)
    : undefined
  // Ask Stripe to calculate tax and customer balance on the discounted price.
  // Inline price data here is preview-only and never creates a subscription.
  const price = promotion && next ? await stripeClient().prices.retrieve(next.id) : undefined
  let invoice
  if (next && up)
    invoice = await stripeClient().invoices.createPreview({
      automatic_tax: { enabled: true },
      ...(a.stripe_customer_id
        ? { customer: a.stripe_customer_id }
        : { customer_details: { address: b.address ?? a.address } }),
      ...(sub && currentItem
        ? {
            subscription: sub.id,
            subscription_details: {
              items: [{ id: currentItem.id, price: next.id }],
              proration_behavior: 'always_invoice',
            },
          }
        : { subscription_details: { items: [promotion && price ? {
            price_data: {
              currency: price.currency,
              product: typeof price.product === 'string' ? price.product : price.product.id,
              recurring: { interval: 'month' },
              unit_amount: next.amount - promotion.applied_cents,
              tax_behavior: price.tax_behavior ?? undefined,
            },
          } : { price: next.id }] } }),
    })
  const [count] =
    await sql`select count(*)::int as n from openstead.projects where organization_id=${org.id} and status<>'REMOVED'`
  return c.json({
    promotion,
    slug: org.slug,
    billed_via_partner: false,
    plan_change_type: tier === a.plan ? 'none' : up ? 'upgrade' : 'downgrade',
    number_of_projects: count.n,
    breakdown: invoice
      ? invoice.lines.data.map((l) => ({
          description: l.description ?? 'Subscription',
          total_price: (l.amount + (promotion && l.pricing?.price_details?.product === (typeof price?.product === "string" ? price.product : price?.product?.id) ? promotion.applied_cents : 0)) / 100,
          quantity: l.quantity ?? 1,
        }))
      : [],
    projects: [],
    pending_subscription_flow: true,
    monthly_invoice_tax_status: invoice?.total_taxes?.length ? 'calculated' : 'not_applicable',
    upfront_charge: invoice
      ? {
          total: invoice.amount_due / 100,
          taxable_amount: invoice.subtotal / 100,
          customer_balance: invoice.starting_balance / 100,
          prorated_credit:
            invoice.lines.data.filter((l) => l.amount < 0).reduce((n, l) => n - l.amount, 0) / 100,
          tax: null,
          tax_status: invoice.total_taxes?.length ? 'calculated' : 'not_applicable',
        }
      : null,
  })
})
export async function changeOrganizationSubscription(
  orgId: number,
  b: z.infer<typeof change>,
  userId: string,
  key: string
) {
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${orgId},7322)`
    return performOrganizationSubscriptionChange(orgId, b, userId, key)
  })
}
async function performOrganizationSubscriptionChange(
  orgId: number,
  b: z.infer<typeof change>,
  userId: string,
  key: string
) {
  const existingAccount = await billingAccount(orgId)
  const requestedTier = b.tier === 'tier_payg' && existingAccount.plan === 'team' ? 'team' : normalized(b.tier)
  const targetLimits = entitlements(requestedTier)
  const [allocation] =
    await sql`select (select count(*) from openstead.projects where organization_id=${orgId} and status not in ('REMOVED','INIT_FAILED')) as projects,(select count(*) from openstead.memberships where organization_id=${orgId})+(select count(*) from openstead.invitations where organization_id=${orgId} and expires_at>now()) as members`
  if (
    Number(allocation.projects) > targetLimits.projects ||
    Number(allocation.members) > targetLimits.members
  )
    throw new HTTPException(409, {
      message: 'Remove extra projects or members before changing to this plan.',
    })
  const org = { id: orgId },
    customer = await ensureCustomer(orgId),
    client = stripeClient(),
    prices = await planPrices(),
    tier = requestedTier,
    next = prices.find((p) => p.tier === tier)
  const sub = await syncSubscription(customer),
    a = await billingAccount(Number(org.id)),
    item = sub?.items.data[0]
  if (b.expected_promo_cents && (sub || tier !== 'pro' || !campaignsEnabled()))
    throw new HTTPException(409, {message: 'Promotion changed. Refresh your checkout before paying.'})
  if (sub && tier === a.plan) {
    const enable = b.tier === 'tier_payg' && (a.plan === 'pro' || a.plan === 'team') && sub.status === 'active'
    if (b.tier === 'tier_payg' && !enable)
      throw new HTTPException(409, { message: 'An active paid subscription is required to enable overages.' })
    await sql`update openstead.billing_accounts set spend_cap=${!enable},overage_enabled=${enable},overage_enabled_at=case when ${enable} then coalesce(overage_enabled_at,now()) else null end where organization_id=${org.id}`
    return { pending_payment_intent_secret: null }
  }
  if (b.address || b.billing_name || b.tax_id)
    await saveBillingProfile(
      Number(org.id),
      { address: b.address, billing_name: b.billing_name, tax_id: b.tax_id },
      userId
    )
  if (b.payment_method) {
    await ownedMethod(b.payment_method, customer, true)
    await client.paymentMethods.attach(b.payment_method, { customer })
    await client.customers.update(customer, {
      invoice_settings: { default_payment_method: b.payment_method },
    })
  }
  if (tier === 'free') {
    if (sub)
      await client.subscriptions.update(
        sub.id,
        { cancel_at_period_end: true },
        { idempotencyKey: `${org.id}-${key}` }
      )
    return { pending_payment_intent_secret: null }
  }
  if (!next) throw new HTTPException(400, { message: 'Choose a configured billing plan.' })
  let result
  if (sub && item) {
    const current = prices.find((p) => p.tier === a.plan)
    if (next.amount < (current?.amount ?? 0)) {
      if (sub.schedule)
        throw new HTTPException(409, {
          message: 'A plan change is already scheduled. Review it in the billing portal.',
        })
      const schedule = await client.subscriptionSchedules.create(
        { from_subscription: sub.id },
        { idempotencyKey: `schedule-${org.id}-${key}` }
      )
      await client.subscriptionSchedules.update(
        schedule.id,
        {
          end_behavior: 'release',
          phases: [
            {
              items: sub.items.data.map((i) => ({ price: i.price.id, quantity: i.quantity ?? 1 })),
              start_date: schedule.current_phase!.start_date,
              end_date: item.current_period_end,
            },
            {
              items: [{ price: next.id, quantity: 1 }],
              duration: { interval: 'month', interval_count: 1 },
            },
          ],
        },
        { idempotencyKey: `phases-${org.id}-${key}` }
      )
      return { pending_payment_intent_secret: null }
    }
    if (sub.schedule)
      throw new HTTPException(409, {
        message: 'Review the scheduled plan change in the billing portal before upgrading.',
      })
    result = await client.subscriptions.update(
      sub.id,
      {
        items: [{ id: item.id, price: next.id }],
        proration_behavior: 'always_invoice',
        payment_behavior: 'pending_if_incomplete',
        cancel_at_period_end: false,
        expand: ['latest_invoice.confirmation_secret'],
      },
      { idempotencyKey: `${org.id}-${key}` }
    )
  } else {
    const promo = campaignsEnabled() && tier==='pro' ? await discount(sql,client,customer,next.id) : {}
    if (b.expected_promo_cents && promo.applied_cents !== b.expected_promo_cents)
      throw new HTTPException(409, {message: 'Promotion changed. Refresh your checkout before paying.'})
    result = await client.subscriptions.create(
      {
        customer,
        automatic_tax: { enabled: true },
        items: [{ price: next.id }],
        payment_behavior: 'default_incomplete',
        payment_settings: { save_default_payment_method: 'on_subscription' },
        ...(promo.discounts ? {discounts:promo.discounts} : {}),
        metadata: { openstead_organization_id: String(org.id), openstead_plan: tier, ...(promo.hash ? {openstead_campaign:promo.hash} : {}) },
        expand: ['latest_invoice.confirmation_secret'],
      },
      { idempotencyKey: `${org.id}-${key}` }
    )
  }
  await syncSubscription(customer)
  const invoice = typeof result.latest_invoice === 'object' ? result.latest_invoice : null
  const secret = invoice?.confirmation_secret?.client_secret ?? null
  return {
    pending_payment_intent_secret: secret,
    // When Stripe requires confirmation, Studio records the successful payment there.
    purchase: !secret && invoice?.status === 'paid' && invoice.amount_paid > 0
      ? { id: invoice.id, amount: invoice.amount_paid, currency: invoice.currency, product: tier }
      : undefined,
  }
}
billingApi.put('/platform/organizations/:slug/billing/subscription', async (c) => {
  const org = await billingAccess(c, true),
    b = change.extend({ xAdsConsent: z.unknown().optional() }).parse(await c.req.json()),
    key = z
      .string()
      .uuid()
      .parse(c.req.header('Idempotency-Key') ?? randomUUID())
  const account = c.get('account')
  const result = await changeOrganizationSubscription(Number(org.id), b, account.id, key)
  if ('purchase' in result && result.purchase) {
    reportXPurchase(xEmail(c.req.raw, b.xAdsConsent, account.email), result.purchase)
  }
  return c.json(result)
})
billingApi.post('/platform/organizations/:slug/billing/subscription/confirm', async (c) => {
  const org = await billingAccess(c, true),
    b = z.object({
      payment_intent_id: z.string().regex(/^pi_/),
      xAdsConsent: z.unknown().optional(),
    }).parse(await c.req.json()),
    a = await billingAccount(Number(org.id)),
    intent = await stripeClient().paymentIntents.retrieve(b.payment_intent_id)
  const customer = typeof intent.customer === 'string' ? intent.customer : intent.customer?.id
  if (!a.stripe_customer_id || customer !== a.stripe_customer_id)
    throw new HTTPException(404, { message: 'Payment not found for this organization.' })
  await syncSubscription(a.stripe_customer_id)
  if (intent.status !== 'succeeded')
    return c.json({ message: 'Payment confirmation is still pending.' }, 202)
  if (!intent.metadata.openstead_credit_order) {
    reportXPurchase(xEmail(c.req.raw, b.xAdsConsent, c.get('account').email), {
      id: intent.id,
      amount: intent.amount_received,
      currency: intent.currency,
    })
  }
  return c.json({ pending_payment_intent_secret: null })
})
billingApi.post('/platform/organizations/:slug/billing/checkout', async (c) => {
  const org = await billingAccess(c, true),
    b = z.object({ tier: z.enum(['pro', 'team']) }).parse(await c.req.json()),
    customer = await ensureCustomer(Number(org.id)),
    a = await billingAccount(Number(org.id))
  if (a.subscription_id)
    throw new HTTPException(409, {
      message: 'Manage the existing subscription from billing settings.',
    })
  const price = (await planPrices()).find((p) => p.tier === b.tier)!
  const promo = campaignsEnabled() && b.tier==='pro' ? await discount(sql,stripeClient(),customer,price.id) : {}
  if(promo.expires && promo.expires<Date.now()/1000+1860)throw new HTTPException(409,{message:'Promotion too close to expiry for hosted checkout.'})
  const session = await stripeClient().checkout.sessions.create(
    {
      customer,
      automatic_tax: { enabled: true },
      mode: 'subscription',
      line_items: [{ price: price.id, quantity: 1 }],
      client_reference_id: String(org.id),
      ...(promo.discounts ? {discounts:promo.discounts,expires_at:Math.min(Math.floor(Date.now()/1000)+82800,promo.expires!)} : {}),
      subscription_data: { metadata: { openstead_organization_id: String(org.id), ...(promo.hash ? {openstead_campaign:promo.hash} : {}) } },
      success_url: `${config.SITE_URL}/org/${org.slug}/billing?checkout=success`,
      cancel_url: `${config.SITE_URL}/org/${org.slug}/billing?checkout=canceled`,
    },
    { idempotencyKey: `checkout-${org.id}-${c.req.header('Idempotency-Key') ?? randomUUID()}` }
  )
  return c.json({ url: session.url })
})
