import { Hono } from 'hono'
import { getConnInfo } from '@hono/node-server/conninfo'
import { randomUUID, createHash } from 'node:crypto'
import { z } from 'zod'
import { sql } from './database.ts'
import { config } from './config.ts'
import { randomToken, tokenHash } from './security.ts'
import type { AppRow } from './oauth-apps.ts'
import { appUrl, oauthScopes } from './oauth-policy.ts'

export const oauthProtocol = new Hono()
const attempts = new Map<string, { count: number; expires: number }>()
oauthProtocol.use('*', async (c, next) => {
  const now = Date.now()
  for (const [key, entry] of attempts) if (entry.expires <= now) attempts.delete(key)
  const address = getConnInfo(c).remote.address ?? 'unknown'
  const entry = attempts.get(address) ?? { count: 0, expires: now + 60_000 }
  if ((!attempts.has(address) && attempts.size >= 10_000) || entry.count >= 120) {
    c.header('Retry-After', '60')
    return c.json(
      { error: 'temporarily_unavailable', error_description: 'Wait a minute before trying again.' },
      429
    )
  }
  entry.count++
  attempts.set(address, entry)
  await next()
})
const authorizeBody = z
  .object({
    client_id: z.string().min(1).max(150),
    response_type: z.literal('code'),
    redirect_uri: appUrl,
    scope: z.string().max(1000),
    state: z.string().min(16).max(512),
    code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    code_challenge_method: z.literal('S256'),
  })
  .strict()
oauthProtocol.get('/authorize', async (c) => {
  const params = new URL(c.req.url).searchParams
  for (const key of params.keys())
    if (params.getAll(key).length !== 1) return c.json({ error: 'invalid_request' }, 400)
  const parsed = authorizeBody.safeParse(Object.fromEntries(params))
  if (!parsed.success)
    return c.json(
      {
        error: 'invalid_request',
        error_description:
          'Use authorization code flow with an exact callback URL, state and S256 PKCE.',
      },
      400
    )
  const b = parsed.data
  const [app] = await sql<
    AppRow[]
  >`select * from openstead.oauth_apps where client_id=${b.client_id}`
  if (!app || !app.redirect_uris.includes(b.redirect_uri))
    return c.json(
      {
        error: 'invalid_request',
        error_description: 'Application or callback URL is not registered.',
      },
      400
    )
  const scopes = oauthScopes
    .array()
    .min(1)
    .safeParse([...new Set(b.scope.split(' ').filter(Boolean))])
  if (!scopes.success || scopes.data.some((s) => !app.scopes.includes(s)))
    return c.json({ error: 'invalid_scope' }, 400)
  const id = randomUUID()
  const reserved = await sql.begin(async (tx) => {
    await tx`select id from openstead.oauth_apps where id=${app.id} for update`
    await tx`delete from openstead.oauth_requests where app_id=${app.id} and expires_at<now()-interval '1 day'`
    const [{ count }] = await tx<
      { count: number }[]
    >`select count(*)::int as count from openstead.oauth_requests where app_id=${app.id} and expires_at>now()`
    if (count >= 100) return false
    await tx`insert into openstead.oauth_requests(id,app_id,redirect_uri,state,scopes,code_challenge) values(${id},${app.id},${b.redirect_uri},${b.state},${scopes.data},${b.code_challenge})`
    return true
  })
  if (!reserved)
    return c.json(
      {
        error: 'temporarily_unavailable',
        error_description: 'Too many outstanding authorization requests.',
      },
      429
    )
  const url = new URL('/authorize', config.SITE_URL)
  url.searchParams.set('auth_id', id)
  c.header('Referrer-Policy', 'no-referrer')
  return c.redirect(url.href, 302)
})

const tokenBody = z
  .object({
    grant_type: z.enum(['authorization_code', 'refresh_token']),
    client_id: z.string().max(150).optional(),
    client_secret: z.string().max(150).optional(),
    code: z.string().max(150).optional(),
    redirect_uri: z.string().max(2048).optional(),
    code_verifier: z
      .string()
      .regex(/^[A-Za-z0-9._~-]{43,128}$/)
      .optional(),
    refresh_token: z.string().max(150).optional(),
  })
  .strict()
type TokenResult = {
  access_token: string
  refresh_token: string
  scope: string
  token_type: 'Bearer'
  expires_in: number
}
oauthProtocol.post('/token', async (c) => {
  const contentType = c.req.header('content-type')?.split(';')[0]
  let raw: unknown
  if (contentType === 'application/x-www-form-urlencoded') {
    const form = new URLSearchParams(await c.req.text())
    for (const key of form.keys())
      if (form.getAll(key).length !== 1) return c.json({ error: 'invalid_request' }, 400)
    raw = Object.fromEntries(form)
  } else if (contentType === 'application/json') raw = await c.req.json()
  else return c.json({ error: 'invalid_request' }, 400)
  const parsed = tokenBody.safeParse(raw)
  if (!parsed.success) return c.json({ error: 'invalid_request' }, 400)
  const b = parsed.data
  let clientId = b.client_id,
    secret = b.client_secret
  const authorization = c.req.header('authorization')
  if (authorization) {
    if (!authorization.startsWith('Basic ') || clientId || secret)
      return c.json({ error: 'invalid_client' }, 401)
    const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8'),
      split = decoded.indexOf(':')
    if (split < 1) return c.json({ error: 'invalid_client' }, 401)
    try {
      clientId = decodeURIComponent(decoded.slice(0, split))
      secret = decodeURIComponent(decoded.slice(split + 1))
    } catch {
      return c.json({ error: 'invalid_client' }, 401)
    }
  }
  if (!clientId || !secret) return c.json({ error: 'invalid_client' }, 401)
  const result = await sql.begin(async (tx) => {
    const [client] = await tx<
      { id: string; secret_id: string }[]
    >`select a.id,s.id as secret_id from openstead.oauth_apps a join openstead.oauth_client_secrets s on s.app_id=a.id where a.client_id=${clientId!} and s.secret_hash=${tokenHash(secret!)} for share of a,s`
    if (!client) return { error: 'invalid_client' } as const
    let grantId: string, familyId: string, scopes: string[]
    if (b.grant_type === 'authorization_code') {
      if (!b.code || !b.redirect_uri || !b.code_verifier) return { error: 'invalid_grant' } as const
      const [r] = await tx<
        { id: string; grant_id: string; code_challenge: string; scopes: string[] }[]
      >`select r.id,r.grant_id,r.code_challenge,r.scopes from openstead.oauth_requests r join openstead.oauth_grants g on g.id=r.grant_id join openstead.memberships m on m.organization_id=g.organization_id and m.user_id=g.user_id join auth.users u on u.id=g.user_id where u.deleted_at is null and u.email_confirmed_at is not null and (u.banned_until is null or u.banned_until<now()) and r.code_hash=${tokenHash(b.code)} and r.app_id=${client.id} and r.redirect_uri=${b.redirect_uri} and r.code_expires_at>now() and r.consumed_at is null and m.role='owner' for update of r`
      if (
        !r ||
        createHash('sha256').update(b.code_verifier).digest('base64url') !== r.code_challenge
      )
        return { error: 'invalid_grant' } as const
      await tx`update openstead.oauth_requests set consumed_at=now() where id=${r.id}`
      grantId = r.grant_id
      familyId = randomUUID()
      scopes = r.scopes
    } else {
      if (!b.refresh_token) return { error: 'invalid_grant' } as const
      const [old] = await tx<
        {
          id: string
          grant_id: string
          family_id: string
          scopes: string[]
          revoked_at: Date | null
          expired: boolean
        }[]
      >`select t.*,t.refresh_expires_at<=now() as expired from openstead.oauth_tokens t join openstead.oauth_grants g on g.id=t.grant_id join openstead.memberships m on m.organization_id=g.organization_id and m.user_id=g.user_id join auth.users u on u.id=g.user_id where u.deleted_at is null and u.email_confirmed_at is not null and (u.banned_until is null or u.banned_until<now()) and t.refresh_hash=${tokenHash(b.refresh_token)} and g.app_id=${client.id} and m.role='owner' for update of t`
      if (!old || old.expired) return { error: 'invalid_grant' } as const
      if (old.revoked_at) {
        await tx`update openstead.oauth_tokens set revoked_at=coalesce(revoked_at,now()) where family_id=${old.family_id}`
        return { error: 'invalid_grant' } as const
      }
      await tx`update openstead.oauth_tokens set revoked_at=now() where id=${old.id}`
      grantId = old.grant_id
      familyId = old.family_id
      scopes = old.scopes
    }
    const access = 'openstead_oauth_' + randomToken(),
      refresh = 'openstead_refresh_' + randomToken()
    await tx`insert into openstead.oauth_tokens(id,grant_id,family_id,scopes,access_hash,refresh_hash) values(${randomUUID()},${grantId},${familyId},${scopes},${tokenHash(access)},${tokenHash(refresh)})`
    await tx`update openstead.oauth_client_secrets set last_used_at=now() where id=${client.secret_id}`
    return {
      access_token: access,
      refresh_token: refresh,
      scope: scopes.join(' '),
      token_type: 'Bearer',
      expires_in: 3600,
    } satisfies TokenResult
  })
  if ('error' in result) {
    if (result.error === 'invalid_client')
      c.header('WWW-Authenticate', 'Basic realm="Openstead OAuth"')
    return c.json(result, result.error === 'invalid_client' ? 401 : 400)
  }
  c.header('Pragma', 'no-cache')
  return c.json(result)
})
