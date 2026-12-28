import { sql } from './database.ts'
import { stripeClient } from './billing-stripe.ts'
import { quotaPrices } from './quota-pricing.ts'
import { addonRates, type PaidAddon } from './project-addon-pricing.ts'
import { quotaMetric } from './quota-policy.ts'

export function invoiceLineDescription(metric: string) {
  const key = metric.slice('ADDON_'.length)
  if (metric.startsWith('ADDON_') && Object.hasOwn(addonRates, key))
    return addonRates[key as PaidAddon].name + ' (prorated)'
  const usage = quotaMetric.parse(metric)
  return `Additional ${usage.toLowerCase().replaceAll('_', ' ')} (${quotaPrices[usage].description})`
}

// A closed billing period is invoiced once. Stripe's hosted invoice page is
// served by the existing organization-owned invoice payment-link endpoint.
export async function invoiceClosedOverages(getStripe = stripeClient, organizationId?: number) {
  const periods = await sql`select c.organization_id,c.period_start,b.stripe_customer_id
    from openstead.usage_overage_charges c
    join openstead.billing_accounts b on b.organization_id=c.organization_id
    left join openstead.usage_overage_invoices i on i.organization_id=c.organization_id and i.period_start=c.period_start
    where c.period_end <= now() and b.stripe_customer_id is not null
    and i.stripe_invoice_id is null
    and (${organizationId ?? null}::bigint is null or c.organization_id=${organizationId ?? null})
    group by c.organization_id,c.period_start,b.stripe_customer_id
    having round(sum(c.amount_usd)*100)>0
    order by c.period_start limit 25`
  for (const period of periods) {
    try {
      await sql.begin(async (tx) => {
        await tx`select id from openstead.organizations where id=${period.organization_id} for update`
        const [existing] = await tx`select stripe_invoice_id from openstead.usage_overage_invoices where organization_id=${period.organization_id} and period_start=${period.period_start}`
        if (existing?.stripe_invoice_id) return
        const charges = await tx`select metric,amount_usd::float8 as amount from openstead.usage_overage_charges where organization_id=${period.organization_id} and period_start=${period.period_start} order by metric`
        const stripe = getStripe()
        const key = `openstead-overages-${period.organization_id}-${new Date(period.period_start).toISOString()}`
        // Recover an invoice created by an earlier attempt, even after Stripe's
        // idempotency-key retention window expires.
        let invoice
        for await (const candidate of stripe.invoices.list({ customer: period.stripe_customer_id, limit: 100 })) {
          if (candidate.metadata?.openstead_overage_key === key) {
            invoice = candidate
            break
          }
        }
        if (!invoice)
          invoice = await stripe.invoices.create({
            customer: period.stripe_customer_id,
            currency: 'usd',
            collection_method: 'send_invoice',
            days_until_due: 14,
            auto_advance: false,
            pending_invoice_items_behavior: 'exclude',
            automatic_tax: { enabled: true },
            metadata: { openstead_overage_key: key },
            description: 'Openstead additional usage'
          }, { idempotencyKey: key })
        if (invoice.status === 'draft') {
          const existingMetrics = new Set<string>()
          for await (const line of stripe.invoices.listLineItems(invoice.id, { limit: 100 }))
            if (line.metadata?.openstead_metric) existingMetrics.add(line.metadata.openstead_metric)
          let cumulative = 0
          for (const charge of charges) {
            const metric = String(charge.metric)
            const before = Math.round(cumulative * 100)
            cumulative += charge.amount
            const cents = Math.round(cumulative * 100) - before
            if (!cents || existingMetrics.has(metric)) continue
            await stripe.invoiceItems.create(
              {
                customer: period.stripe_customer_id,
                invoice: invoice.id,
                amount: cents,
                currency: 'usd',
                description: invoiceLineDescription(metric),
                metadata: { openstead_metric: metric },
              },
              { idempotencyKey: `${key}-${metric}` }
            )
          }
          invoice = await stripe.invoices.finalizeInvoice(invoice.id, { auto_advance: false }, { idempotencyKey: `${key}-finalize` })
        }
        if (invoice.status === 'open' || invoice.status === 'paid')
          await tx`insert into openstead.usage_overage_invoices(organization_id,period_start,stripe_invoice_id) values(${period.organization_id},${period.period_start},${invoice.id}) on conflict do nothing`
      })
    } catch {
      console.error('Usage invoice creation failed; retrying on the next pass.')
    }
  }
}
