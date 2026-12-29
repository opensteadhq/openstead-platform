import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { reportXPurchase, reportXSignup, xEmail } from '../src/x-conversions.ts'

test('X only gets opted-in signups and paid orders with the original IDs', async (t) => {
  const previous = process.env.X_PIXEL_TOKEN
  t.after(() => {
    if (previous === undefined) delete process.env.X_PIXEL_TOKEN
    else process.env.X_PIXEL_TOKEN = previous
  })
  const requests: Request[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    requests.push(new Request(url, options))
    return new Response(null, { status: 200 })
  })

  const request = new Request('https://example.org/signup')
  const email = ' Person@Example.org '
  const id = randomUUID()
  delete process.env.X_PIXEL_TOKEN
  reportXSignup(request, id, email)
  process.env.X_PIXEL_TOKEN = 'unit-test'
  reportXSignup(request, undefined, email)
  reportXSignup(request, 'invalid', email)
  reportXSignup(new Request(request, { headers: { 'Sec-GPC': '1' } }), id, email)
  const hash = xEmail(request, true, email)
  const order = { id: randomUUID(), amount: 3195, currency: 'usd' }
  reportXPurchase(xEmail(request, false, email), order)
  reportXPurchase(hash, { ...order, amount: 0 })
  reportXPurchase(hash, undefined)
  assert.equal(requests.length, 0)

  reportXSignup(request, id, email)
  reportXPurchase(hash, order)
  assert.equal(requests.length, 2)
  const expected = createHash('sha256').update('person@example.org').digest('hex')
  for (const [index, sent] of requests.entries()) {
    assert.equal(sent.url, 'https://ads-api.x.com/12/measurement/conversions/qmxyf')
    assert.equal(sent.method, 'POST')
    assert.equal(sent.headers.get('X-Pixel-Token'), 'unit-test')
    const { conversions } = await sent.json()
    assert.equal(conversions.length, 1)
    const event = conversions[0]
    assert.equal(new Date(event.conversion_time).toISOString(), event.conversion_time)
    assert.deepEqual(event.identifiers, [{ hashed_email: expected }])
    assert.equal(event.event_id, index ? 'tw-qmxyf-qmxyg' : 'tw-qmxyf-qmxyh')
    assert.equal(event.conversion_id, index ? order.id : id)
    assert.equal(event.value, index ? 31.95 : undefined)
    assert.equal(event.price_currency, index ? 'USD' : undefined)
  }
})
