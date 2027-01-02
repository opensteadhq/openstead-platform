import { campaignsEnabled, claim } from './campaign.ts'
import { reportXPurchase, xEmail } from './x-conversions.ts'
import { billingAttempt } from './billing-captcha.ts'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import type Stripe from 'stripe'
import { billingApi, billingAccess, saveBillingProfile } from './billing-api.ts'
import {
  addressSchema,
  taxSchema,
  billingAccount,
  ensureCustomer,
  stripeClient,
  ownedMethod,
  cents,
} from './billing-stripe.ts'
import { sql } from './database.ts'
const purchase = z.object({
  amount: z.number().int().min(300).max(2000),
  address: addressSchema.optional(),
  tax_id: taxSchema.optional(),
  billing_name: z.string().trim().min(1).max(200).optional(),
  payment_method_id: z.string().regex(/^pm_/).optional(),
  hcaptcha_token: z.string().optional(),
})
async function taxPreview(
  amount: number,
  address: z.infer<typeof addressSchema>,
  taxId?: z.infer<typeof taxSchema>
) {
  const taxCode = z
    .string()
    .regex(/^txcd_/)
    .safeParse(process.env.STRIPE_CREDIT_TAX_CODE)
  if (!taxCode.success)
    throw new HTTPException(503, {
      message:
        'Credit purchases need tax configuration. Ask the organization owner to complete billing setup.',
    })
  return stripeClient().tax.calculations.create({
    currency: 'usd',
    customer_details: {
      address,
      address_source: 'billing',
      ...(taxId
        ? {
            tax_ids: [
              {
                type: taxId.type as Stripe.Tax.CalculationCreateParams.CustomerDetails.TaxId.Type,
                value: taxId.value,
              },
            ],
          }
        : {}),
    },
    line_items: [
      {
        amount: cents(amount),
        reference: 'openstead-prepaid-credits',
        tax_code: taxCode.data,
        tax_behavior: 'exclusive',
      },
    ],
  })
}
billingApi.get('/platform/organizations/:slug/billing/credits/balance', async (c) => {
  const org = await billingAccess(c),
    a = await billingAccount(Number(org.id))
  let balance = 0
  if (a.stripe_customer_id) {
    const customer = await stripeClient().customers.retrieve(a.stripe_customer_id)
    if (!customer.deleted) balance = Math.max(0, -customer.balance)
  }
  const [promotion] =
    campaignsEnabled() && a.stripe_customer_id
      ? await sql`
        select g.expires as expires_at,
          greatest(0, c.cents - coalesce(sum(coalesce(u.paid_cents,u.cents)),0))::int as available_cents,
          coalesce(sum(u.cents) filter (where u.paid_invoice is null),0)::int as reserved_cents
        from openstead.pro_claims g join openstead.pro_campaigns c using(hash)
        left join openstead.pro_uses u using(customer)
        where g.customer=${a.stripe_customer_id} and g.org=${org.id} and g.expires>now()
        group by g.customer,g.expires,c.cents`
      : []
  return c.json({
    total_balance_cents: balance,
    billing_via_partner: false,
    promotion: promotion ?? null,
  })
})
billingApi.post('/platform/organizations/:slug/billing/credits/preview', async (c) => {
  const org = await billingAccess(c),
    b = purchase.parse(await c.req.json()),
    a = await billingAccount(Number(org.id)),
    address = addressSchema.parse(b.address ?? a.address),
    t = await taxPreview(b.amount, address, b.tax_id ?? a.tax_id),
    tax = t.tax_amount_exclusive + t.tax_amount_inclusive
  return c.json({
    amount: b.amount,
    total: t.amount_total / 100,
    currency: 'usd',
    tax_status: 'calculated',
    tax: {
      tax_amount: tax / 100,
      tax_rate_percentage: (tax / cents(b.amount)) * 100,
      total_amount_excluding_tax: b.amount,
      total_amount_including_tax: t.amount_total / 100,
      currency: 'usd',
    },
  })
})
export async function applyPurchasedCredits(intent: Stripe.PaymentIntent) {
  if (intent.status !== 'succeeded' || !intent.metadata.openstead_credit_order) return
  const client = stripeClient()
  const conversion = await sql.begin(async (tx) => {
    const [order] =
      await tx`select o.*,a.stripe_customer_id from openstead.billing_credit_orders o join openstead.billing_accounts a on a.organization_id=o.organization_id where o.id=${intent.metadata.openstead_credit_order} for update of o`
    if (!order) return
    const customer = typeof intent.customer === 'string' ? intent.customer : intent.customer?.id
    if (
      customer !== order.stripe_customer_id ||
      intent.amount_received !== order.total_cents ||
      intent.currency !== 'usd'
    )
      throw new Error('Credit payment does not match the order.')
    if (order.balance_transaction_id) return
    let existing: Stripe.CustomerBalanceTransaction | undefined
    for await (const b of client.customers.listBalanceTransactions(customer!, { limit: 100 }))
      if (b.metadata?.openstead_credit_order === String(order.id)) {
        existing = b
        break
      }
    const entry =
      existing ??
      (await client.customers.createBalanceTransaction(
        customer!,
        {
          amount: -order.amount_cents,
          currency: 'usd',
          description: 'Openstead prepaid credits',
          metadata: { openstead_credit_order: String(order.id) },
        },
        { idempotencyKey: `openstead-credit-${order.id}` }
      ))
    const taxTransaction = order.tax_calculation_id
      ? await client.tax.transactions.createFromCalculation(
          { calculation: order.tax_calculation_id, reference: `openstead-credit-${order.id}` },
          { idempotencyKey: `openstead-credit-tax-${order.id}` }
        )
      : undefined
    await tx`update openstead.billing_credit_orders set x_email_hash=null,tax_transaction_id=${taxTransaction?.id ?? null},status='credited',payment_intent_id=${intent.id},balance_transaction_id=${entry.id} where id=${order.id}`
    return { hash: order.x_email_hash, orderId: String(order.id) }
  })
  // Either the initial request or the Stripe webhook wins the row lock. Only report after commit.
  if (conversion?.hash) {
    reportXPurchase(conversion.hash, {
      id: conversion.orderId,
      amount: intent.amount_received,
      currency: intent.currency,
    })
  }
}
function creditResult(id: string, intent: Stripe.PaymentIntent) {
  return {
    status: intent.status,
    payment_intent_secret: intent.client_secret,
    purchase: intent.status === 'succeeded'
      ? { id, amount: intent.amount_received, currency: intent.currency, product: 'Openstead credits' }
      : undefined,
  }
}

billingApi.post('/platform/organizations/:slug/billing/credits/top-up', async (c) => {
  const org = await billingAccess(c, true),
    b = purchase.extend({
      payment_method_id: z.string().regex(/^pm_/),
      xAdsConsent: z.unknown().optional(),
    }).parse(await c.req.json()),
    id = z.string().uuid().parse(c.req.header('Idempotency-Key'))
  const customer = await ensureCustomer(Number(org.id)),
    a = await billingAccount(Number(org.id)),
    address = addressSchema.parse(b.address ?? a.address)
  await ownedMethod(b.payment_method_id, customer, true)
  const [old] = await sql`select * from openstead.billing_credit_orders where id=${id}`
  if (old && Number(old.organization_id) !== Number(org.id))
    throw new HTTPException(404, { message: 'Credit order not found.' })
  if (old && old.amount_cents !== cents(b.amount))
    throw new HTTPException(409, { message: 'Start a new purchase when changing the amount.' })
  if (old?.payment_intent_id) {
    const intent = await stripeClient().paymentIntents.retrieve(old.payment_intent_id)
    await applyPurchasedCredits(intent)
    return c.json(creditResult(id, intent))
  }
  if (old && !old.payment_intent_id) {
    for await (const intent of stripeClient().paymentIntents.list({ customer, limit: 100 })) {
      if (intent.metadata.openstead_credit_order !== id) continue
      await sql`update openstead.billing_credit_orders set payment_intent_id=${intent.id} where id=${id}`
      await applyPurchasedCredits(intent)
      return c.json(creditResult(id, intent))
    }
  }
  const [recent] =
    await sql`select count(*)::int as n from openstead.billing_credit_orders where organization_id=${org.id} and created_at>now()-interval '1 hour'`
  if (recent.n >= 5 && !old)
    throw new HTTPException(429, {
      message: 'Too many credit purchase attempts. Try again in an hour.',
    })
  if (b.address || b.billing_name || b.tax_id)
    await saveBillingProfile(
      Number(org.id),
      { address: b.address, billing_name: b.billing_name, tax_id: b.tax_id },
      c.get('account').id
    )
  await billingAttempt(Number(org.id), 'credit-purchase', b.hcaptcha_token)
  const tax = await taxPreview(b.amount, address, b.tax_id ?? a.tax_id)
  const hash = xEmail(c.req.raw, b.xAdsConsent, c.get('account').email)
  await sql`insert into openstead.billing_credit_orders(id,organization_id,amount_cents,total_cents,tax_calculation_id,x_email_hash) values(${id},${org.id},${cents(b.amount)},${tax.amount_total},${tax.id},${hash ?? null}) on conflict do nothing`
  const [order] = await sql`select * from openstead.billing_credit_orders where id=${id}`
  if (Number(order.organization_id) !== Number(org.id) || order.amount_cents !== cents(b.amount))
    throw new HTTPException(409, {
      message: 'Start a new purchase for this organization and amount.',
    })
  const intent = await stripeClient().paymentIntents.create(
    {
      customer,
      payment_method: b.payment_method_id,
      amount: order.total_cents,
      currency: 'usd',
      confirm: true,
      automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
      metadata: { openstead_credit_order: id, openstead_organization_id: String(org.id) },
    },
    { idempotencyKey: `openstead-credit-purchase-${id}` }
  )
  await sql`update openstead.billing_credit_orders set payment_intent_id=${intent.id},status=${intent.status} where id=${id} and balance_transaction_id is null`
  await applyPurchasedCredits(intent)
  return c.json(creditResult(id, intent))
})
billingApi.post('/platform/organizations/:slug/billing/credits/redeem', async (c) => {
  const org = await billingAccess(c, true),
    body = z
      .object({ code: z.string().trim().min(1).max(100), hcaptcha_token: z.string().optional() })
      .parse(await c.req.json()),
    hash = createHash('sha256').update(body.code).digest('hex'),
    customer = await ensureCustomer(Number(org.id)),
    userId = c.get('account').id
  await billingAttempt(Number(org.id), 'credit-code', body.hcaptcha_token)
  const grant = campaignsEnabled() && await sql.begin(tx=>claim(tx,stripeClient(),customer,Number(org.id),String(userId),hash))
  if(grant)return c.json(grant)
  const amount = await sql.begin(async (tx) => {
    const [code] =
      await tx`select * from openstead.billing_credit_codes where code_hash=${hash} for update`
    if (
      !code ||
      (code.expires_at && new Date(code.expires_at) < new Date()) ||
      (code.organization_id && Number(code.organization_id) !== Number(org.id))
    )
      throw new HTTPException(400, { message: 'This credit code is invalid or expired.' })
    if (code.is_public) {
      const [claim] = await tx`select user_id,organization_id from openstead.billing_credit_code_redemptions
        where code_hash=${hash} and (user_id=${userId} or organization_id=${org.id}) limit 1`
      if (claim)
        throw new HTTPException(409, { message: 'This credit code has already been redeemed by this account or organization.' })
      let existing: Stripe.CustomerBalanceTransaction | undefined
      for await (const entry of stripeClient().customers.listBalanceTransactions(customer, { limit: 100 }))
        if (entry.metadata?.openstead_credit_code === hash && entry.metadata?.openstead_organization_id === String(org.id)) {
          existing = entry
          break
        }
      const entry = existing ?? await stripeClient().customers.createBalanceTransaction(
        customer,
        {
          amount: -code.amount_cents,
          currency: 'usd',
          description: 'Openstead public credit code',
          metadata: { openstead_credit_code: hash, openstead_organization_id: String(org.id) },
        },
        { idempotencyKey: `openstead-code-${hash}-${org.id}` }
      )
      await tx`insert into openstead.billing_credit_code_redemptions
        (code_hash,user_id,organization_id,balance_transaction_id)
        values(${hash},${userId},${org.id},${entry.id})`
      return code.amount_cents
    }
    if (code.redeemed_by && Number(code.redeemed_by) !== Number(org.id))
      throw new HTTPException(409, { message: 'This credit code has already been redeemed.' })
    if (!code.balance_transaction_id) {
      let existing: Stripe.CustomerBalanceTransaction | undefined
      for await (const entry of stripeClient().customers.listBalanceTransactions(customer, {
        limit: 100,
      }))
        if (entry.metadata?.openstead_credit_code === hash) {
          existing = entry
          break
        }
      const entry =
        existing ??
        (await stripeClient().customers.createBalanceTransaction(
          customer,
          {
            amount: -code.amount_cents,
            currency: 'usd',
            description: 'Openstead credit code',
            metadata: { openstead_credit_code: hash },
          },
          { idempotencyKey: `openstead-code-${hash}` }
        ))
      await tx`update openstead.billing_credit_codes set redeemed_by=${org.id},balance_transaction_id=${entry.id} where code_hash=${hash}`
    }
    return code.amount_cents
  })
  return c.json({
    already_redeemed_partner_credits: 0,
    amount_cents: amount,
    credits_expire_at: null,
  })
})
billingApi.get('/platform/organizations/:slug/billing/credits/ledger', async (c) => {
  const org = await billingAccess(c),
    a = await billingAccount(Number(org.id)),
    result = []
  if (a.stripe_customer_id)
    for await (const b of stripeClient().customers.listBalanceTransactions(a.stripe_customer_id, {
      limit: 100,
    })) {
      result.push({
        id: b.id,
        amount_cents: b.amount,
        ending_balance_cents: b.ending_balance,
        description: b.description,
        type: b.type,
        created_at: new Date(b.created * 1000).toISOString(),
      })
      if (result.length >= 1000) break
    }
  return c.json({ data: result })
})
