import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { sql } from '../src/database.ts'
import { invoiceClosedOverages } from '../src/quota-overage-invoices.ts'
import type { stripeClient } from '../src/billing-stripe.ts'

after(async () => { await sql.end() })

test('closed usage creates one hosted invoice with direct amounts and recovers a failed finalization', async () => {
  const slug = 'overage-' + randomUUID()
  const [org] = await sql`insert into openstead.organizations(slug,name,billing_email) values(${slug},'Overage test',${slug+'@example.test'}) returning id`
  const id = Number(org.id)
  const start = new Date('2026-01-01T00:00:00Z')
  const end = new Date('2026-02-01T00:00:00Z')
  const invoice = { id: 'in_test', status: 'draft', metadata: {} as Record<string,string>, hosted_invoice_url: null as string | null }
  const lines: { amount: number; metadata: {openstead_metric: string} }[] = []
  let created = 0
  let failFinalize = true
  const mock = {
    invoices: {
      list: async function* () { if (created) yield invoice },
      create: async (params: { metadata: Record<string,string>; collection_method: string }) => {
        assert.equal(params.collection_method, 'send_invoice')
        created++
        invoice.metadata = params.metadata
        return invoice
      },
      listLineItems: async function* () { yield* lines },
      finalizeInvoice: async () => {
        if (failFinalize) { failFinalize = false; throw new Error('temporary failure') }
        invoice.status = 'open'
        invoice.hosted_invoice_url = 'https://invoice.stripe.com/test'
        return invoice
      },
    },
    invoiceItems: { create: async (line: typeof lines[number]) => { lines.push(line) } },
  }
  try {
    await sql`insert into openstead.billing_accounts(organization_id,stripe_customer_id) values(${id},${'cus_'+slug})`
    await sql`insert into openstead.usage_overage_charges(organization_id,period_start,period_end,metric,amount_usd) values(${id},${start},${end},'EGRESS',1.2),(${id},${start},${end},'AUTH_EMAILS',0.8),(${id},${start},${end},'ADDON_ci_micro',4.50)`
    const factory = () => mock as unknown as ReturnType<typeof stripeClient>
    await invoiceClosedOverages(factory, id)
    await invoiceClosedOverages(factory, id)
    await invoiceClosedOverages(factory, id)
    assert.equal(created, 1)
    assert.equal(lines.length, 3)
    assert.equal(
      lines.find((line) => line.metadata.openstead_metric === 'ADDON_ci_micro')?.amount,
      450
    )
    assert.equal(
      lines.reduce((sum, line) => sum + line.amount, 0),
      650
    )
    assert.equal(invoice.status, 'open')
    const [saved] = await sql`select stripe_invoice_id from openstead.usage_overage_invoices where organization_id=${id}`
    assert.equal(saved.stripe_invoice_id, invoice.id)
  } finally {
    await sql`delete from openstead.usage_overage_invoices where organization_id=${id}`
    await sql`delete from openstead.usage_overage_charges where organization_id=${id}`
    await sql`delete from openstead.organizations where id=${id}`
  }
})
