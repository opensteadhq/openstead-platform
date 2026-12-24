import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readPipelineSubscription } from '../src/project-pipeline-billing.ts'

test('billing periods use the assigned Stripe customer and explicit Openstead plan', async () => {
  const saved = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://api.stripe.com')
    assert.equal(url.searchParams.get('customer'), 'cus_disposable')
    assert.equal(new Headers(init?.headers).get('Stripe-Version'), '2024-06-20')
    return Response.json({
      has_more: false,
      data: [
        {
          customer: 'cus_disposable',
          status: 'active',
          current_period_start: 100,
          current_period_end: 200,
          metadata: { openstead_plan: 'pro' },
          default_payment_method: { type: 'card' },
        },
      ],
    })
  }
  try {
    const subscription = await readPipelineSubscription('cus_disposable', 'sk_test_disposable')
    assert.equal(subscription.current_period_start, 100)
    assert.equal(subscription.current_period_end, 200)
    assert.deepEqual(subscription.plan, { id: 'pro', name: 'Pro' })
    assert.equal(subscription.payment_method_type, 'card')
  } finally {
    globalThis.fetch = saved
  }
})
test('billing rejects absent, unrelated and ambiguous subscriptions', async () => {
  const saved = globalThis.fetch
  try {
    for (const customers of [[], ['cus_other'], ['cus_disposable', 'cus_disposable']]) {
      globalThis.fetch = async () =>
        Response.json({
          has_more: false,
          data: customers.map((customer) => ({
            customer,
            status: 'active',
            current_period_start: 100,
            current_period_end: 200,
            metadata: { openstead_plan: 'pro' },
            default_payment_method: null,
          })),
        })
      await assert.rejects(() => readPipelineSubscription('cus_disposable', 'sk_test_disposable'))
    }
  } finally {
    globalThis.fetch = saved
  }
})
