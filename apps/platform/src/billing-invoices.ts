import type Stripe from 'stripe'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { billingApi, billingAccess } from './billing-api.ts'
import { billingAccount, stripeClient, invoiceCustomer } from './billing-stripe.ts'
import { authenticate } from './security.ts'
import { sql } from './database.ts'
const present = (i: Stripe.Invoice) => ({
  id: i.id,
  invoice_pdf: i.invoice_pdf,
  subscription:
    typeof i.parent?.subscription_details?.subscription === 'string'
      ? i.parent.subscription_details.subscription
      : (i.parent?.subscription_details?.subscription?.id ?? null),
  subtotal: i.subtotal,
  amount_due: i.amount_due,
  number: i.number ?? i.id,
  period_end: i.period_end,
  status: i.status ?? 'draft',
  payment_attempted: i.attempted,
  payment_is_processing: i.status === 'open' && i.collection_method === 'charge_automatically' && i.attempt_count > 0,
  prepaid_credits_applied_cents: Math.max(0, -i.starting_balance),
  amount_refunded_cents: 0,
  credit_notes_applied_cents:
    i.pre_payment_credit_notes_amount + i.post_payment_credit_notes_amount,
  total_cents: i.total,
  payment_details: null,
})
async function ownedInvoice(orgId: number, id: string) {
  const a = await billingAccount(orgId)
  if (!a.stripe_customer_id) throw new HTTPException(404, { message: 'Invoice not found.' })
  const invoice = await stripeClient().invoices.retrieve(z.string().regex(/^in_/).parse(id))
  if (invoiceCustomer(invoice) !== a.stripe_customer_id)
    throw new HTTPException(404, { message: 'Invoice not found for this organization.' })
  return invoice
}
billingApi.on(['GET', 'HEAD'], '/platform/organizations/:slug/billing/invoices', async (c) => {
  const org = await billingAccess(c),
    a = await billingAccount(Number(org.id)),
    q = z
      .object({
        offset: z.coerce.number().int().min(0).max(10000).default(0),
        limit: z.coerce.number().int().min(1).max(100).default(10),
      })
      .parse(c.req.query())
  const data: ReturnType<typeof present>[] = []
  if (a.stripe_customer_id)
    for await (const i of stripeClient().invoices.list({
      customer: a.stripe_customer_id,
      limit: 100,
    })) {
      if (data.length >= 10000)
        throw new HTTPException(422, {
          message: 'Use the billing portal to view older invoice history.',
        })
      data.push(present(i))
    }
  c.header('X-Total-Count', String(data.length))
  return c.req.method === 'HEAD' ? c.body(null) : c.json(data.slice(q.offset, q.offset + q.limit))
})
billingApi.get('/platform/organizations/:slug/billing/invoices/upcoming', async (c) => {
  const org = await billingAccess(c),
    a = await billingAccount(Number(org.id))
  if (!a.subscription_id) return c.json(null)
  const i = await stripeClient().invoices.createPreview({
    customer: a.stripe_customer_id,
    subscription: a.subscription_id,
  })
  return c.json({
    subscription_id: a.subscription_id,
    amount_total: i.amount_due / 100,
    amount_projected: i.total / 100,
    customer_balance: i.starting_balance / 100,
    currency: i.currency,
    tax: null,
    tax_status: i.total_taxes?.length ? 'calculated' : 'not_applicable',
    fixed_fees_billing_mode: 'in_advance',
    billing_cycle_start: new Date(i.period_start * 1000).toISOString(),
    billing_cycle_end: new Date(i.period_end * 1000).toISOString(),
    lines: i.lines.data.map((l) => ({
      description: l.description ?? 'Subscription',
      quantity: l.quantity,
      unit_price: l.quantity ? l.amount / l.quantity / 100 : null,
      unit_price_desc: null,
      amount: l.amount / 100,
      amount_before_discount: l.amount / 100,
      period: {
        start: new Date(l.period.start * 1000).toISOString(),
        end: new Date(l.period.end * 1000).toISOString(),
      },
    })),
  })
})
billingApi.get('/platform/organizations/:slug/billing/invoices/:invoice_id', async (c) => {
  const org = await billingAccess(c)
  return c.json(present(await ownedInvoice(Number(org.id), c.req.param('invoice_id'))))
})
billingApi.post(
  '/platform/organizations/:slug/billing/invoices/:invoice_id/payment-link',
  async (c) => {
    const org = await billingAccess(c, true),
      i = await ownedInvoice(Number(org.id), c.req.param('invoice_id'))
    if (!i.hosted_invoice_url)
      throw new HTTPException(409, { message: 'This invoice does not have a payment link yet.' })
    return c.json({ redirectUrl: i.hosted_invoice_url })
  }
)
billingApi.get('/platform/organizations/:slug/billing/invoices/:invoice_id/receipt', async (c) => {
  const org = await billingAccess(c),
    i = await ownedInvoice(Number(org.id), c.req.param('invoice_id'))
  if (i.status !== 'paid' || !i.invoice_pdf)
    throw new HTTPException(409, { message: 'The paid invoice receipt is not available yet.' })
  return c.json({ receipt_pdf: i.invoice_pdf })
})
billingApi.get('/platform/stripe/invoices/overdue', authenticate, async (c) => {
  const rows =
    await sql`select o.id,o.slug,o.name,b.stripe_customer_id from openstead.organizations o join openstead.memberships m on m.organization_id=o.id join openstead.billing_accounts b on b.organization_id=o.id where m.user_id=${c.get('account').id} and m.role in ('owner','administrator') and b.stripe_customer_id is not null`
  const result = []
  for (const org of rows) {
    let count = 0
    for await (const i of stripeClient().invoices.list({
      customer: org.stripe_customer_id,
      status: 'open',
      limit: 100,
    }))
      if ((i.due_date ?? i.created) < Date.now() / 1000 && (i.attempted || i.collection_method === 'send_invoice')) count++
    if (count) result.push({ organization_id: Number(org.id), overdue_invoice_count: count })
  }
  return c.json(result)
})
