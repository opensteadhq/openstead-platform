import type Stripe from 'stripe'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { billingApi, billingAccess } from './billing-api.ts'
import { stripeClient } from './billing-stripe.ts'
import { sql } from './database.ts'
export async function reconcileCreditRefund(charge: Stripe.Charge) {
  if (!charge.payment_intent || !charge.amount_refunded) return
  const pi = await stripeClient().paymentIntents.retrieve(
    typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent.id
  )
  if (!pi.metadata.openstead_credit_order) return
  await sql.begin(async (tx) => {
    const [order] =
      await tx`select o.*,a.stripe_customer_id from openstead.billing_credit_orders o join openstead.billing_accounts a on a.organization_id=o.organization_id where o.id=${pi.metadata.openstead_credit_order} for update of o`
    if (!order || !order.balance_transaction_id) return
    const customer = typeof charge.customer === 'string' ? charge.customer : charge.customer?.id
    if (
      customer !== order.stripe_customer_id ||
      order.payment_intent_id !== pi.id ||
      charge.currency !== 'usd'
    )
      throw new Error('Refund does not match the credit order.')
    const target = Math.min(
        order.amount_cents,
        Math.round((order.amount_cents * charge.amount_refunded) / order.total_cents)
      ),
      delta = target - order.credits_refunded_cents
    if (delta <= 0) return
    const marker = `${order.id}:${target}`
    let entry: Stripe.CustomerBalanceTransaction | undefined
    for await (const e of stripeClient().customers.listBalanceTransactions(customer!, {
      limit: 100,
    }))
      if (e.metadata?.openstead_credit_refund === marker) {
        entry = e
        break
      }
    if (!entry)
      await stripeClient().customers.createBalanceTransaction(
        customer!,
        {
          amount: delta,
          currency: 'usd',
          description: 'Refunded Openstead prepaid credits',
          metadata: { openstead_credit_refund: marker },
        },
        { idempotencyKey: `openstead-refund-balance-${marker}` }
      )
    if (charge.refunded && order.tax_transaction_id)
      await stripeClient().tax.transactions.createReversal(
        {
          original_transaction: order.tax_transaction_id,
          mode: 'full',
          reference: `openstead-refund-${order.id}`,
        },
        { idempotencyKey: `openstead-refund-tax-${order.id}` }
      )
    await tx`update openstead.billing_credit_orders set refunded_cents=${charge.amount_refunded},credits_refunded_cents=${target},status=${charge.refunded ? 'refunded' : 'partially_refunded'} where id=${order.id}`
  })
}
billingApi.post('/platform/organizations/:slug/billing/credits/orders/:id/refund', async (c) => {
  const org = await billingAccess(c, true),
    id = z.string().uuid().parse(c.req.param('id'))
  const [order] =
    await sql`select o.*,a.stripe_customer_id from openstead.billing_credit_orders o join openstead.billing_accounts a on a.organization_id=o.organization_id where o.id=${id} and o.organization_id=${org.id}`
  if (!order?.payment_intent_id || !order.balance_transaction_id)
    throw new HTTPException(404, { message: 'A completed credit purchase was not found.' })
  const client = stripeClient(),
    pi = await client.paymentIntents.retrieve(order.payment_intent_id)
  const chargeId = typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge?.id
  if (!chargeId)
    throw new HTTPException(409, { message: 'The credit payment is still processing.' })
  const charge = await client.charges.retrieve(chargeId)
  if (charge.amount_refunded) {
    await reconcileCreditRefund(charge)
    return c.json({ status: charge.refunded ? 'refunded' : 'partially_refunded' })
  }
  const customer = await client.customers.retrieve(order.stripe_customer_id)
  if (customer.deleted || -customer.balance < order.amount_cents)
    throw new HTTPException(409, { message: 'Only unused credit purchases can be refunded.' })
  const refund = await client.refunds.create(
    { payment_intent: pi.id, amount: order.total_cents, metadata: { openstead_credit_order: id } },
    { idempotencyKey: `openstead-refund-${id}` }
  )
  await sql`update openstead.billing_credit_orders set refund_id=${refund.id} where id=${id}`
  if (refund.status === 'succeeded')
    await reconcileCreditRefund(await client.charges.retrieve(chargeId))
  return c.json({ status: refund.status })
})
