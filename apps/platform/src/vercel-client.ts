import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
export const vercelSettings = z
  .object({
    OPENSTEAD_VERCEL_CLIENT_ID: z.string().optional(),
    OPENSTEAD_VERCEL_CLIENT_SECRET: z.string().optional(),
    OPENSTEAD_VERCEL_SLUG: z
      .string()
      .regex(/^[a-z0-9-]+$/)
      .default('openstead'),
  })
  .parse(process.env)
export const vercelTokenSchema = z.object({
  access_token: z.string().min(1),
  installation_id: z.string().regex(/^icfg_[A-Za-z0-9]+$/),
  user_id: z.string(),
  team_id: z.string().nullish(),
  expires_in: z.number().positive().optional(),
})
const cache = new Map<string, { token: string; expires: number }>()
const pending = new Map<string, Promise<string>>()
export async function vercelExchange(fields: Record<string, string>) {
  const { OPENSTEAD_VERCEL_CLIENT_ID: id, OPENSTEAD_VERCEL_CLIENT_SECRET: secret } = vercelSettings
  if (!id || !secret)
    throw new HTTPException(503, {
      message: 'Configure the Openstead Vercel integration credentials.',
    })
  const authorizationCode = fields.grant_type === 'authorization_code'
  const body = new URLSearchParams(fields)
  if (authorizationCode) {
    body.set('client_id', id)
    body.set('client_secret', secret)
  }
  const response = await fetch('https://api.vercel.com/v2/oauth/access_token', {
    method: 'POST',
    headers: {
      ...(!authorizationCode
        ? { authorization: 'Basic ' + Buffer.from(id + ':' + secret).toString('base64') }
        : {}),
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    const code = typeof payload?.error === 'string' ? payload.error : payload?.error?.code
    if (code === 'invalid_grant' || code === 'invalid_code')
      throw new HTTPException(409, {
        message: authorizationCode
          ? 'Vercel rejected this authorization code. Start a fresh install from Vercel.'
          : 'Vercel no longer authorizes this installation. Reconnect it from Vercel.',
      })
    if (code === 'invalid_client' || code === 'unauthorized_client')
      throw new HTTPException(424, {
        message: 'Vercel rejected the Openstead integration credentials. Contact Openstead support.',
      })
    if (response.status === 429)
      throw new HTTPException(429, { message: 'Vercel is rate limiting authorization. Retry shortly.' })
    throw new HTTPException(424, {
      message: 'Vercel could not authorize this integration. Contact Openstead support if it persists.',
    })
  }
  return vercelTokenSchema.parse(await response.json())
}
export async function vercelToken(installation: string) {
  const entry = cache.get(installation)
  if (entry && entry.expires > Date.now() + 120000) return entry.token
  let promise = pending.get(installation)
  if (!promise) {
    promise = vercelExchange({ grant_type: 'client_credentials', installation_id: installation })
      .then((value) => {
        if (value.installation_id !== installation) throw new Error('Vercel installation mismatch')
        cache.set(installation, {
          token: value.access_token,
          expires: Date.now() + (value.expires_in ?? 3600) * 1000,
        })
        return value.access_token
      })
      .finally(() => pending.delete(installation))
    pending.set(installation, promise)
  }
  return promise
}
export async function vercelRequest(
  installation: { configuration_id: string; team_id: string | null },
  path: string,
  method = 'GET',
  body?: unknown
) {
  if (!path.startsWith('/') || path.startsWith('//')) throw Error('Invalid Vercel path')
  const url = new URL(path, 'https://api.vercel.com')
  if (installation.team_id) url.searchParams.set('teamId', installation.team_id)
  const response = await fetch(url, {
    method,
    headers: {
      authorization: 'Bearer ' + (await vercelToken(installation.configuration_id)),
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok)
    throw new HTTPException(response.status === 404 ? 404 : response.status === 429 ? 429 : 502, {
      message:
        'Vercel could not complete this operation. Check installation permissions and try again.',
    })
  return response.status === 204 ? null : response.json()
}
