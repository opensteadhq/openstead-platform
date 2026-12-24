import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, membership, randomToken, tokenHash, type Env } from './security.ts'
import type { OAuthScope } from './oauth-policy.ts'

type Authorization = {
  id: string
  app_id: string
  user_id: string
  name: string
  website: string
  icon: string | null
  redirect_uri: string
  state: string
  scopes: OAuthScope[]
  expires_at: Date
  approved_at: Date | null
  denied_at: Date | null
  approved_organization_slug: string | null
}
export const oauthConsent = new Hono<Env>()
const sessionOnly = async (c: import('hono').Context<Env>, next: import('hono').Next) => {
  if (c.get('authKind') !== 'session')
    throw new HTTPException(403, { message: 'Sign in to authorize an application.' })
  await next()
}
oauthConsent.use('/oauth/authorizations/*', authenticate, sessionOnly)
oauthConsent.use('/organizations/:slug/oauth/authorizations/*', authenticate, sessionOnly)
oauthConsent.get('/oauth/authorizations/:id', async (c) => {
  const id = z.string().uuid().parse(c.req.param('id'))
  const [request] = await sql<Authorization[]>`
    update openstead.oauth_requests r set user_id=${c.get('account').id}
    from openstead.oauth_apps a where r.id=${id} and r.app_id=a.id
      and r.expires_at>now() and r.denied_at is null and (r.user_id is null or r.user_id=${c.get('account').id})
    returning r.*,a.name,a.website,a.icon,
      (select o.slug from openstead.oauth_grants g join openstead.organizations o on o.id=g.organization_id where g.id=r.grant_id) as approved_organization_slug`
  if (!request)
    throw new HTTPException(404, {
      message:
        'Authorization request expired or unavailable. Start connecting the application again.',
    })
  return c.json({
    app_id: request.app_id,
    name: request.name,
    website: request.website,
    ...(request.icon ? { icon: request.icon } : {}),
    domain: new URL(request.website).hostname,
    redirect_uri: request.redirect_uri,
    expires_at: request.expires_at.toISOString(),
    scopes: request.scopes,
    registration_type: 'manual',
    grant_kind: 'organization_bound',
    project_scoping_mode: false,
    allow_partial_grants: false,
    ...(request.approved_at
      ? {
          approved_at: request.approved_at.toISOString(),
          approved_organization_slug: request.approved_organization_slug,
        }
      : {}),
  })
})
oauthConsent.post('/organizations/:slug/oauth/authorizations/:id', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'), ['owner'])
  const id = z.string().uuid().parse(c.req.param('id'))
  const raw = await c.req.text()
  const body = z
    .object({
      project_refs: z.array(z.string()).max(0).optional(),
      partial: z.literal(false).optional(),
    })
    .strict()
    .parse(raw ? JSON.parse(raw) : {})
  void body
  const url = await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [owner] =
      await tx`select 1 from openstead.memberships where organization_id=${org.id} and user_id=${c.get('account').id} and role='owner'`
    if (!owner)
      throw new HTTPException(403, { message: 'Only an owner can authorize organization access.' })
    const [r] = await tx<
      Authorization[]
    >`select * from openstead.oauth_requests where id=${id} and user_id=${c.get('account').id} and expires_at>now() and approved_at is null and denied_at is null for update`
    if (!r)
      throw new HTTPException(409, {
        message: 'Authorization request expired or already completed. Start connecting again.',
      })
    const [app] = await tx<
      { scopes: string[]; redirect_uris: string[] }[]
    >`select scopes,redirect_uris from openstead.oauth_apps where id=${r.app_id} for share`
    if (
      !app ||
      !app.redirect_uris.includes(r.redirect_uri) ||
      r.scopes.some((s) => !app.scopes.includes(s))
    )
      throw new HTTPException(409, { message: 'The application changed. Start connecting again.' })
    // Reconsenting invalidates previous tokens rather than upgrading their permissions in place.
    await tx`delete from openstead.oauth_grants where app_id=${r.app_id} and organization_id=${org.id}`
    const grantId = randomUUID(),
      code = randomToken()
    await tx`insert into openstead.oauth_grants(id,app_id,organization_id,user_id,scopes) values(${grantId},${r.app_id},${org.id},${c.get('account').id},${r.scopes})`
    await tx`update openstead.oauth_requests set approved_at=now(),grant_id=${grantId},code_hash=${tokenHash(code)},code_expires_at=now()+interval '60 seconds' where id=${id}`
    await tx`update openstead.partner_installations i set grant_id=${grantId},authorized_at=now() from openstead.marketplace_listings l,openstead.projects p where i.listing_slug=l.slug and l.app_id=${r.app_id} and i.project_ref=p.ref and p.organization_id=${org.id} and l.published_at is not null and i.expires_at>now()`
    await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${c.get('account').id},${org.id},'oauth.grant_approved')`
    const redirect = new URL(r.redirect_uri)
    redirect.searchParams.set('code', code)
    redirect.searchParams.set('state', r.state)
    return redirect.href
  })
  return c.json({ url })
})
oauthConsent.delete('/organizations/:slug/oauth/authorizations/:id', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'))
  const id = z.string().uuid().parse(c.req.param('id'))
  const rows =
    await sql`update openstead.oauth_requests set denied_at=now() where id=${id} and user_id=${c.get('account').id} and approved_at is null and denied_at is null and expires_at>now() returning id`
  if (!rows.length)
    throw new HTTPException(404, { message: 'Authorization request expired or already completed.' })
  await sql`insert into openstead.audit_events(user_id,organization_id,action) values(${c.get('account').id},${org.id},'oauth.grant_declined')`
  return c.json({ id })
})
