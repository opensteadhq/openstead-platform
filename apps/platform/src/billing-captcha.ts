import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { config } from './config.ts'
import { sql } from './database.ts'
export async function billingAttempt(organizationId: number, action: string, token?: string) {
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${organizationId},7321)`
    const [row] =
      await tx`select count(*)::int as n from openstead.billing_attempts where organization_id=${organizationId} and action=${action} and created_at>now()-interval '1 hour'`
    if (row.n >= 10)
      throw new HTTPException(429, { message: 'Too many billing attempts. Try again in an hour.' })
    await tx`insert into openstead.billing_attempts(organization_id,action) values(${organizationId},${action})`
  })
  await checkBillingCaptcha(token)
}
export async function checkBillingCaptcha(token?: string) {
  if (
    config.NODE_ENV !== 'production' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(new URL(config.SITE_URL).hostname)
  )
    return
  const secret = process.env.HCAPTCHA_SECRET_KEY
  const sitekey = process.env.HCAPTCHA_SITE_KEY
  if (!secret || !sitekey)
    throw new HTTPException(503, {
      message: 'Billing verification needs configuration. Contact your organization owner.',
    })
  if (!token) throw new HTTPException(400, { message: 'Complete the verification and try again.' })
  const response = await fetch('https://api.hcaptcha.com/siteverify', {
    method: 'POST',
    body: new URLSearchParams({ secret, sitekey, response: token }),
    signal: AbortSignal.timeout(10000),
  })
  const result = z
    .object({
      success: z.boolean(),
      hostname: z.string().optional(),
      'error-codes': z.array(z.string()).optional(),
    })
    .parse(await response.json())
  // hCaptcha's hostname is informational and can report the parent domain or not-provided.
  // The provider validates the expected sitekey in the verification request instead.
  if (!response.ok || !result.success) {
    console.warn('Billing verification rejected', {
      success: result.success,
      hostname: result.hostname,
      codes: result['error-codes'],
    })
    throw new HTTPException(400, { message: 'Verification expired. Try again.' })
  }
}
