import { createHash } from 'node:crypto'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import type Stripe from 'stripe'
import type postgres from 'postgres'

export const campaign = z
  .object({
    name: z.string().regex(/^[A-Z][A-Z0-9_-]{5,39}$/),
    amount: z.number().int().min(100).max(100000),
    limit: z.number().int().min(1).max(10000),
    days: z.number().int().min(1).max(365),
    until: z.coerce.date().refine((d) => d.getTime() > Date.now()),
  })
  .strict()
export const digest = (name: string) => createHash('sha256').update(name).digest('hex')
export function checkClaim(count: number, limit: number, prior: boolean) {
  if (count >= limit) throw new HTTPException(409, { message: 'Campaign fully claimed.' })
  if (prior) throw new HTTPException(409, { message: 'Only first-time subscribers are eligible.' })
}
export function installment(
  amount: number,
  spent: number,
  price: number,
  expires: number,
  now: number
) {
  return now >= expires ? 0 : Math.max(0, Math.min(amount - spent, price))
}
export async function firstTime(client: Stripe, customer: string) {
  for await (const sub of client.subscriptions.list({ customer, status: 'all', limit: 100 }))
    if (!['incomplete_expired'].includes(sub.status)) return false
  return true
}
export async function claim(
  tx: postgres.TransactionSql,
  client: Stripe,
  customer: string,
  org: number,
  user: string,
  hash: string
) {
  await tx`select pg_advisory_xact_lock(${org},7322)`
  const [code] = await tx`select * from openstead.pro_campaigns where hash=${hash} for update`
  if (!code) return null
  const [info] = await tx`select count(*)::int as used from openstead.pro_claims where hash=${hash}`
  checkClaim(info.used, code.max_claims, !(await firstTime(client, customer)))
  const [grant] = await tx`insert into openstead.pro_claims(hash,org,uid,customer,expires)
    select hash,${org},${user},${customer},clock_timestamp()+valid_days*interval '24 hours'
    from openstead.pro_campaigns where hash=${hash} and closes>clock_timestamp()
    on conflict do nothing returning expires`
  if (!grant) throw new HTTPException(409, { message: 'Promotion expired or already claimed.' })
  return {
    amount_cents: code.cents,
    credits_expire_at: grant.expires,
    already_redeemed_partner_credits: 0,
  }
}
// Preview is read-only. An abandoned checkout's initial reservation is reusable.
export async function previewCredit(
  sql: postgres.Sql,
  client: Stripe,
  customer: string,
  price: number
) {
  const [g] = await sql`
    select g.expires,c.cents,
      coalesce(sum(coalesce(u.paid_cents,u.cents)),0)::int as spent
    from openstead.pro_claims g join openstead.pro_campaigns c using(hash)
    left join openstead.pro_uses u on u.customer=g.customer
      and (u.invoice<>'initial' or u.paid_invoice is not null)
    where g.customer=${customer} and g.expires>now()
    group by g.customer,g.expires,c.cents`
  if (!g || !(await firstTime(client, customer))) return
  const applied = installment(g.cents, g.spent, price, +new Date(g.expires), Date.now())
  if (applied)
    return {
      applied_cents: applied,
      remaining_cents: g.cents - g.spent - applied,
      expires_at: g.expires,
    }
}

export async function discount(
  sql: postgres.Sql,
  client: Stripe,
  customer: string,
  price: string,
  invoice?: Stripe.Invoice
) {
  return sql.begin(async (tx) => {
    const [g] = await tx`select * from openstead.pro_claims join openstead.pro_campaigns using(hash)
      where customer=${customer} and expires>clock_timestamp() for update of pro_claims`
    if (!g) return {}
    const key = invoice?.id ?? 'initial'
    const [prev] =
      await tx`select * from openstead.pro_uses where customer=${customer} and invoice=${key}`
    if (prev?.paid_invoice) return {}
    if (!invoice && !(await firstTime(client, customer))) return {}
    if (invoice) {
      const sub = invoice.parent?.subscription_details?.subscription
      if (
        !sub ||
        typeof sub !== 'string' ||
        (await client.subscriptions.retrieve(sub)).metadata.openstead_campaign !== g.hash
      )
        return {}
    }
    const p = await client.prices.retrieve(price)
    if (
      !p.unit_amount ||
      p.currency !== 'usd' ||
      p.recurring?.interval !== 'month' ||
      p.recurring.interval_count !== 1
    )
      throw Error('Invalid Pro price')
    const [sum] =
      await tx`select coalesce(sum(coalesce(paid_cents,cents)),0)::int as spent from openstead.pro_uses where customer=${customer}`
    const amount =
      prev?.cents ??
      installment(g.cents, sum.spent, p.unit_amount, +new Date(g.expires), Date.now())
    if (!amount) return {}
    const id = 'os_' + digest(g.hash + customer + key).slice(0, 36)
    if (!prev) {
      await client.coupons.create(
        {
          id,
          amount_off: amount,
          currency: 'usd',
          duration: 'once',
          max_redemptions: 1,
          applies_to: { products: [typeof p.product === 'string' ? p.product : p.product.id] },
          redeem_by: Math.floor(+new Date(g.expires) / 1000),
        },
        { idempotencyKey: id }
      )
      await tx`insert into openstead.pro_uses(customer,invoice,cents) values(${customer},${key},${amount})`
    }
    return {
      applied_cents: amount,
      discounts: [{ coupon: id }],
      hash: String(g.hash),
      expires: Math.floor(+new Date(g.expires) / 1000),
    }
  })
}
export async function renewal(sql: postgres.Sql, client: Stripe, event: Stripe.Invoice) {
  if (
    event.billing_reason !== 'subscription_cycle' ||
    typeof event.customer !== 'string' ||
    !event.id
  )
    return
  const price = process.env.STRIPE_PRICE_PRO
  if (!price || !event.lines.data.some((l) => l.pricing?.price_details?.price === price)) return
  const [grant] =
    await sql`select 1 from openstead.pro_claims where customer=${event.customer} and expires>now()`
  if (!grant) return
  const inv = await client.invoices.retrieve(event.id)
  if (inv.status !== 'draft' || inv.discounts.length || inv.subtotal <= 0) return
  const promo = await discount(sql, client, event.customer, price, inv)
  if (promo.discounts)
    await client.invoices.update(
      event.id,
      { discounts: promo.discounts },
      { idempotencyKey: 'campaign-' + event.id }
    )
}

export const campaignsEnabled = () => process.env.OPENSTEAD_PRO_CAMPAIGNS === 'enabled'

export async function settle(sql: postgres.Sql, client: Stripe, event: Stripe.Invoice) {
  if (typeof event.customer !== 'string' || !event.id || !event.total_discount_amounts?.length)
    return
  const key = event.billing_reason === 'subscription_create' ? 'initial' : event.id
  const [g] =
    await sql`select hash from openstead.pro_claims join openstead.pro_uses using(customer)
 where customer=${event.customer} and invoice=${key} and paid_invoice is null`
  if (!g) return
  const id = 'os_' + digest(g.hash + event.customer + key).slice(0, 36)
  const invoice = await client.invoices.retrieve(event.id, {
    expand: ['total_discount_amounts.discount'],
  })
  if (invoice.status !== 'paid') return
  for (const line of invoice.total_discount_amounts ?? []) {
    const c = typeof line.discount === 'string' ? null : line.discount.source.coupon
    if ((typeof c === 'string' ? c : c?.id) === id)
      await sql`update openstead.pro_uses set paid_cents=${line.amount},paid_invoice=${event.id}
 where customer=${event.customer} and invoice=${key} and paid_invoice is null`
  }
}
