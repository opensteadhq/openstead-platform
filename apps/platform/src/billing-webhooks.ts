import { campaignsEnabled, renewal, settle } from './campaign.ts'
import { queueBillingNotification } from './billing-mail.ts'
import { reconcileCreditRefund } from './billing-refunds.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { stripeClient, syncSubscription } from './billing-stripe.ts'
import { applyPurchasedCredits } from './billing-credits.ts'
import { sql } from './database.ts'
export const billingWebhooks = new Hono()
billingWebhooks.post('/platform/stripe/webhook', async (c) => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET
  if (!secret)
    throw new HTTPException(503, { message: 'Configure the billing webhook signing secret.' })
  let event
  try {
    event = await stripeClient().webhooks.constructEventAsync(
      await c.req.text(),
      c.req.header('Stripe-Signature') ?? '',
      secret
    )
  } catch {
    throw new HTTPException(400, { message: 'Invalid billing webhook signature.' })
  }
  const live = /^([rs]k)_live_/.test(process.env.STRIPE_SECRET_KEY ?? '')
  if (event.livemode !== live)
    throw new HTTPException(400, { message: 'Billing webhook mode does not match.' })
  const [done] = await sql`select id from openstead.billing_events where id=${event.id}`
  if (done) return c.json({ received: true })
  if(campaignsEnabled() && event.type==='invoice.paid') await settle(sql,stripeClient(),event.data.object)
  if(campaignsEnabled() && event.type==='invoice.created') await renewal(sql,stripeClient(),event.data.object)
  if (event.type === 'charge.refunded')
    await reconcileCreditRefund(await stripeClient().charges.retrieve(event.data.object.id))
  if (event.type === 'payment_intent.succeeded')
    await applyPurchasedCredits(await stripeClient().paymentIntents.retrieve(event.data.object.id))
  if (
    event.type === 'customer.subscription.created' ||
    event.type === 'customer.subscription.updated' ||
    event.type === 'customer.subscription.deleted'
  ) {
    const customer = event.data.object.customer
    await syncSubscription(typeof customer === 'string' ? customer : customer.id)
  }
  if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
    const customer = event.data.object.customer
    if (customer) await syncSubscription(typeof customer === 'string' ? customer : customer.id)
  }
  await queueBillingNotification(event)
  await sql`insert into openstead.billing_events(id,type) values(${event.id},${event.type}) on conflict do nothing`
  return c.json({ received: true })
})
