import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkBillingCaptcha } from '../src/billing-captcha.ts'
import { config } from '../src/config.ts'

test('billing verifies the expected sitekey without treating hostname as authentication', async (t) => {
  t.mock.property(config, 'NODE_ENV', 'production')
  t.mock.property(config, 'SITE_URL', 'https://app.openstead.tech')
  const previous = [process.env.HCAPTCHA_SECRET_KEY, process.env.HCAPTCHA_SITE_KEY]
  process.env.HCAPTCHA_SECRET_KEY = 'fixture-secret'
  process.env.HCAPTCHA_SITE_KEY = 'fixture-sitekey'
  t.after(() => {
    for (const [index, key] of ['HCAPTCHA_SECRET_KEY', 'HCAPTCHA_SITE_KEY'].entries()) {
      if (previous[index] === undefined) delete process.env[key]
      else process.env[key] = previous[index]
    }
  })
  let calls = 0
  const response = { success: true, hostname: 'openstead.tech' }
  t.mock.method(globalThis, 'fetch', async (...[url, options]: Parameters<typeof fetch>) => {
    calls++
    assert.equal(url, 'https://api.hcaptcha.com/siteverify')
    const body = options?.body as URLSearchParams
    assert.equal(body.get('sitekey'), 'fixture-sitekey')
    assert.equal(body.get('secret'), 'fixture-secret')
    assert.equal(body.get('response'), 'fixture-token')
    return Response.json(response)
  })
  await checkBillingCaptcha('fixture-token')
  response.hostname = 'not-provided'
  await checkBillingCaptcha('fixture-token')
  response.success = false
  await assert.rejects(checkBillingCaptcha('fixture-token'), /Verification expired/)
  await assert.rejects(checkBillingCaptcha(), /Complete the verification/)
  assert.equal(calls, 3)
})
