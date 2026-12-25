import type Stripe from 'stripe'
import { sql } from './database.ts'
import { enqueueMail } from './mail-worker.ts'
import { config } from './config.ts'
export async function queueBillingNotification(event: Stripe.Event) {
  const supported = [
    'invoice.paid',
    'invoice.payment_failed',
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
    'payment_intent.succeeded',
    'charge.refunded',
  ]
  if (!supported.includes(event.type)) return
  const object = event.data.object
  if (!('customer' in object) || !object.customer) return
  const customer = typeof object.customer === 'string' ? object.customer : object.customer.id
  const [org] =
    await sql`select o.id,o.slug,o.billing_email,b.additional_emails from openstead.organizations o join openstead.billing_accounts b on b.organization_id=o.id where b.stripe_customer_id=${customer}`
  if (!org) return
  if (
    event.type === 'payment_intent.succeeded' &&
    !('metadata' in object && object.metadata?.openstead_credit_order)
  )
    return
  if (
    event.type === 'charge.refunded' &&
    !('metadata' in object && object.metadata?.openstead_credit_order)
  ) {
    // Charge metadata may be empty when the credit purchase was tagged on its PaymentIntent.
    if (!('payment_intent' in object) || !object.payment_intent) return
    const id =
      typeof object.payment_intent === 'string' ? object.payment_intent : object.payment_intent.id
    const [order] =
      await sql`select id from openstead.billing_credit_orders where payment_intent_id=${id} and organization_id=${org.id}`
    if (!order) return
  }
  const title =
    event.type === 'invoice.payment_failed'
      ? 'Openstead invoice payment failed'
      : event.type === 'invoice.paid'
        ? 'Openstead invoice paid'
        : event.type === 'payment_intent.succeeded'
          ? 'Openstead credit purchase received'
          : event.type === 'charge.refunded'
            ? 'Openstead credit refund updated'
            : 'Openstead subscription updated'
  let body =
    event.type === 'invoice.payment_failed'
      ? 'Your invoice payment failed. Review your invoice and update your payment method to avoid service interruption.'
      : event.type === 'invoice.paid'
        ? 'Your Openstead invoice has been paid. You can view or download it in billing settings.'
        : event.type === 'payment_intent.succeeded'
          ? 'Your credit payment was received. Review your credit balance in billing settings.'
          : event.type === 'charge.refunded'
            ? 'A refund for your Openstead credit purchase has been updated. Review billing settings for the current balance.'
            : 'Your organization subscription has changed. Review the current plan and billing period in billing settings.'
  body += `\n\n${config.SITE_URL}/org/${org.slug}/billing`
  for (const recipient of new Set<string>([org.billing_email, ...(org.additional_emails ?? [])]))
    await enqueueMail(recipient, title, body, `stripe:${event.id}:${recipient}`)
}
