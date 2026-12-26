import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
process.env.STRIPE_SECRET_KEY = 'sk_test_openstead_billing_acceptance'
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_local_acceptance_only'
process.env.STRIPE_PRICE_PRO = 'price_pro'
process.env.STRIPE_PRICE_TEAM = 'price_team'
process.env.STRIPE_CREDIT_TAX_CODE = 'txcd_20030000'
const { app } = await import('../src/app.ts')
const { sql } = await import('../src/database.ts')
const { config } = await import('../src/config.ts')
const { stripeClient } = await import('../src/billing-stripe.ts')
assert.notEqual(config.NODE_ENV, 'production')
const fixture = JSON.parse(readFileSync('/tmp/openstead-f056-browser.json'))
const login = await fetch('http://localhost:9999/token?grant_type=password', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: fixture.email, password: fixture.password }),
})
const auth = await login.json()
assert(auth.access_token)
const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + auth.access_token }
const originalFetch = globalThis.fetch
mock.method(globalThis, 'fetch', async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (new URL(url).hostname === 'localhost' || new URL(url).hostname === '127.0.0.1')
    return originalFetch(input, init)
  throw Error('Unexpected external request in billing acceptance test.')
})
const s = stripeClient(),
  customers = new Map(),
  intents = new Map(),
  subs = new Map(),
  entries = new Map(),
  charges = new Map()
let balanceWrites = 0,
  subWrites = 0
mock.method(s.prices, 'retrieve', async (id) => ({
  id,
  active: true,
  currency: 'usd',
  unit_amount: id === 'price_pro' ? 2900 : 7900,
  recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
}))
mock.method(s.customers, 'create', async (b) => {
  const c = {
    id: 'cus_' + randomUUID(),
    ...b,
    balance: 0,
    invoice_settings: { default_payment_method: null },
  }
  customers.set(c.id, c)
  return c
})
mock.method(s.customers, 'retrieve', async (id) => {
  assert(customers.has(id))
  return customers.get(id)
})
mock.method(s.customers, 'update', async (id, b) => {
  Object.assign(customers.get(id), b)
  return customers.get(id)
})
mock.method(s.customers, 'listTaxIds', async () => ({ data: [], has_more: false }))
mock.method(s.customers, 'createTaxId', async () => ({ id: 'txi_fixture' }))
mock.method(s.customers, 'deleteTaxId', async () => ({ deleted: true }))
mock.method(s.paymentMethods, 'retrieve', async (id) => ({
  id,
  customer: id === 'pm_alien' ? 'cus_other' : null,
  type: 'card',
}))
mock.method(s.paymentMethods, 'attach', async (id, b) => ({ id, customer: b.customer }))
mock.method(s.paymentMethods, 'detach', async () => {
  throw Error('Foreign method should never be detached.')
})
mock.method(s.paymentMethods, 'list', () => ({ async *[Symbol.asyncIterator]() {} }))
mock.method(s.setupIntents, 'create', async () => ({ client_secret: 'seti_fixture_secret_local' }))
mock.method(s.subscriptions, 'list', async (b) => ({
  data: [...subs.values()].filter((v) => v.customer === b.customer),
  has_more: false,
}))
mock.method(s.subscriptions, 'create', async (b) => {
  subWrites++
  const sub = {
    id: 'sub_fixture',
    ...b,
    status: 'active',
    items: {
      data: [
        {
          id: 'si_fixture',
          price: { id: b.items[0].price },
          quantity: 1,
          current_period_start: 1700000000,
          current_period_end: 1900000000,
        },
      ],
    },
    latest_invoice: { confirmation_secret: null },
  }
  subs.set(sub.id, sub)
  return sub
})
mock.method(s.subscriptions, 'update', async (id, b) => {
  const v = subs.get(id)
  Object.assign(v, b)
  return v
})
mock.method(s.invoices, 'createPreview', async () => ({
  amount_due: 1500,
  total: 1500,
  subtotal: 1500,
  starting_balance: 0,
  total_taxes: [],
  lines: { data: [] },
}))
mock.method(s.invoices, 'list', () => ({ async *[Symbol.asyncIterator]() {} }))
mock.method(s.invoices, 'retrieve', async () => ({ id: 'in_alien', customer: 'cus_other' }))
mock.method(s.tax.calculations, 'create', async (b) => ({
  id: 'taxcalc_fixture',
  amount_total: b.line_items[0].amount,
  tax_amount_exclusive: 0,
  tax_amount_inclusive: 0,
}))
mock.method(s.tax.transactions, 'createFromCalculation', async () => ({ id: 'tax_fixture' }))
mock.method(s.tax.transactions, 'createReversal', async () => ({ id: 'tax_reversal_fixture' }))
mock.method(s.charges, 'retrieve', async (id) => charges.get(id))
mock.method(s.refunds, 'create', async (b) => {
  const pi = intents.get(b.payment_intent)
  const charge = charges.get(pi.latest_charge)
  charge.amount_refunded = b.amount
  charge.refunded = true
  return { id: 're_fixture', status: 'succeeded' }
})
mock.method(s.paymentIntents, 'create', async (b) => {
  const i = {
    id: 'pi_' + randomUUID(),
    ...b,
    amount_received: b.amount,
    status: 'succeeded',
    client_secret: 'pi_fixture_secret_local',
  }
  i.latest_charge = 'ch_' + randomUUID()
  charges.set(i.latest_charge, {
    id: i.latest_charge,
    payment_intent: i.id,
    customer: i.customer,
    amount_refunded: 0,
    currency: 'usd',
    refunded: false,
  })
  intents.set(i.id, i)
  return i
})
mock.method(s.paymentIntents, 'retrieve', async (id) => intents.get(id))
mock.method(s.customers, 'listBalanceTransactions', (customer) => ({
  async *[Symbol.asyncIterator]() {
    for (const e of entries.get(customer) ?? []) yield e
  },
}))
mock.method(s.customers, 'createBalanceTransaction', async (customer, b) => {
  balanceWrites++
  const c = customers.get(customer)
  c.balance += b.amount
  const e = {
    id: 'cbtxn_' + randomUUID(),
    ...b,
    ending_balance: c.balance,
    created: Date.now() / 1000,
    type: 'adjustment',
  }
  entries.set(customer, [...(entries.get(customer) ?? []), e])
  return e
})
async function req(path, method = 'GET', body, extra = {}) {
  const r = await app.request(path, {
    method,
    headers: { ...headers, ...extra },
    body: body ? JSON.stringify(body) : undefined,
  })
  let data
  try {
    data = await r.json()
  } catch {}
  return { r, data }
}
let slug, id, eventId
try {
  let result = await req('/platform/organizations', 'POST', {
    name: 'F073-F076 Disposable Acceptance',
    tier: 'tier_free',
  })
  assert.equal(result.r.status, 201)
  slug = result.data.slug
  id = result.data.id
  const base = '/platform/organizations/' + slug
  result = await req(base, 'PATCH', { opt_in_tags: ['AI_SQL_GENERATOR_OPT_IN'] })
  assert.equal(result.r.status, 200)
  assert.deepEqual(result.data.opt_in_tags, ['AI_SQL_GENERATOR_OPT_IN'])
  result = await req(base, 'PATCH', { opt_in_tags: [] })
  assert.equal(result.r.status, 200)
  assert.deepEqual(result.data.opt_in_tags, [])
  const [org] = await sql`select id from openstead.organizations where slug=${slug}`
  id = org.id
  result = await req(base + '/customer')
  assert.equal(result.r.status, 200)
  assert.equal(result.data.balance, 0)
  const profile = {
    billing_name: 'Acceptance Company',
    email: 'billing@example.test',
    additional_emails: ['one@example.test', 'two@example.test'],
    address: {
      line1: '1 Test Street',
      city: 'Test City',
      state: 'CA',
      postal_code: '94107',
      country: 'US',
    },
    tax_id: { type: 'us_ein', value: '123456789', country: 'US' },
  }
  result = await req(base + '/customer', 'PUT', { ...profile, dry_run: true })
  assert.equal(result.r.status, 200)
  result = await req(base + '/customer')
  assert.notEqual(result.data.billing_name, profile.billing_name)
  result = await req(base + '/customer', 'PUT', profile)
  assert.equal(result.r.status, 200)
  result = await req(base + '/customer')
  assert.equal(result.data.address.country, 'US')
  assert.equal(result.data.additional_emails.length, 2)
  result = await req(base + '/customer', 'PUT', { address: { ...profile.address, country: 'GB' } })
  assert.equal(result.r.status, 400)
  result = await req(base + '/customer', 'PUT', {
    tax_id: { type: 'gb_vat', value: '1234', country: 'US' },
  })
  assert.equal(result.r.status, 400)
  result = await req(base + '/customer', 'PUT', { clear_tax_id: true })
  assert.equal(result.r.status, 200)
  result = await req(base + '/tax-ids')
  assert.equal(result.data.tax_id, null)
  result = await req(base + '/billing/plans')
  assert.deepEqual(
    result.data.plans.filter((p) => ['pro', 'team'].includes(p.id)).map((p) => p.price),
    [29, 79]
  )
  result = await req(base + '/billing/subscription')
  assert.equal(result.data.plan.id, 'free')
  result = await req(base + '/payments/setup-intent', 'POST', {})
  assert.equal(result.r.status, 200)
  assert(result.data.client_secret)
  result = await req(base + '/payments/default', 'PUT', { payment_method_id: 'pm_alien' })
  assert.equal(result.r.status, 404)
  result = await req(base + '/payments', 'DELETE', { card_id: 'pm_alien' })
  assert.equal(result.r.status, 404)
  result = await req(base + '/billing/invoices/in_alien')
  assert.equal(result.r.status, 404)
  result = await req(
    base + '/billing/subscription',
    'PUT',
    { tier: 'tier_pro', payment_method: 'pm_fixture' },
    { 'Idempotency-Key': randomUUID() }
  )
  assert.equal(result.r.status, 200)
  assert.equal(subWrites, 1)
  result = await req(base + '/billing/subscription')
  assert.equal(result.data.plan.id, 'pro')
  result = await req(base + '/billing/subscription', 'PUT', { tier: 'tier_payg' })
  assert.equal(result.r.status, 200)
  result = await req(base + '/billing/subscription')
  assert.equal(result.data.usage_billing_enabled, true)
  result = await req(base + '/billing/subscription', 'PUT', { tier: 'tier_free' })
  assert.equal(result.r.status, 200)
  assert.equal(subs.get('sub_fixture').cancel_at_period_end, true)
  const order = randomUUID()
  result = await req(base + '/billing/credits/preview', 'POST', { amount: 300 })
  assert.equal(result.r.status, 200)
  assert.equal(result.data.total, 300)
  result = await req(
    base + '/billing/credits/top-up',
    'POST',
    { amount: 300, payment_method_id: 'pm_fixture' },
    { 'Idempotency-Key': order }
  )
  assert.equal(result.r.status, 200)
  assert.equal(result.data.status, 'succeeded')
  result = await req(
    base + '/billing/credits/top-up',
    'POST',
    { amount: 300, payment_method_id: 'pm_fixture' },
    { 'Idempotency-Key': order }
  )
  assert.equal(result.r.status, 200)
  assert.equal(balanceWrites, 1)
  result = await req(base + '/billing/credits/balance')
  assert.equal(result.data.total_balance_cents, 30000)
  result = await req(base + '/billing/credits/ledger')
  assert.equal(result.data.data.length, 1)
  result = await req(
    base + '/billing/credits/top-up',
    'POST',
    { amount: 500, payment_method_id: 'pm_fixture' },
    { 'Idempotency-Key': order }
  )
  assert.equal(result.r.status, 409)
  const intent = [...intents.values()][0],
    payload = JSON.stringify({
      id: 'evt_' + order,
      object: 'event',
      type: 'payment_intent.succeeded',
      livemode: false,
      data: { object: intent },
    })
  eventId = 'evt_' + order
  const signature = s.webhooks.generateTestHeaderString({
    payload,
    secret: process.env.STRIPE_WEBHOOK_SECRET,
  })
  for (let n = 0; n < 2; n++) {
    const r = await app.request('/platform/stripe/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature },
      body: payload,
    })
    assert.equal(r.status, 200)
  }
  assert.equal(balanceWrites, 1)
  result = await req(base + '/billing/credits/orders/' + order + '/refund', 'POST', {})
  assert.equal(result.r.status, 200)
  assert.equal(result.data.status, 'succeeded')
  assert.equal(balanceWrites, 2)
  result = await req(base + '/billing/credits/orders/' + order + '/refund', 'POST', {})
  assert.equal(result.r.status, 200)
  assert.equal(balanceWrites, 2)
  result = await req(base + '/billing/credits/balance')
  assert.equal(result.data.total_balance_cents, 0)
  const invalid = await app.request('/platform/stripe/webhook', {
    method: 'POST',
    headers: { 'Stripe-Signature': 'invalid' },
    body: payload,
  })
  assert.equal(invalid.status, 400)
  console.log(
    'PASS billing profiles/dry-run/country-tax validation, live catalog mapping, subscription upgrade/spend-cap/cancellation, payment and invoice ownership, credit purchase/retry/ledger/refund, signed duplicate webhook handling. Stripe operations were mocked; no live charge.'
  )
} finally {
  if (id) {
    await sql`delete from openstead.billing_credit_orders where organization_id=${id}`
    if (eventId) await sql`delete from openstead.billing_events where id=${eventId}`
    await sql`delete from openstead.organizations where id=${id}`
  }
  mock.restoreAll()
  await sql.end()
}
