import type { platformComponents } from 'api-types'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, membership, randomToken, tokenHash, type Env } from './security.ts'
import { appBody, type OAuthScope } from './oauth-policy.ts'

export type AppRow = {
  id: string
  organization_id: number
  client_id: string
  name: string
  website: string
  icon: string | null
  scopes: OAuthScope[]
  redirect_uris: string[]
  created_at: Date
}
export const appResponse = (app: AppRow) =>
  ({
    id: app.id,
    name: app.name,
    website: app.website,
    ...(app.icon ? { icon: app.icon } : {}),
    client_id: app.client_id,
    scopes: app.scopes,
    redirect_uris: app.redirect_uris,
    created_at: app.created_at.toISOString(),
    registration_type: 'manual' as const,
    grant_kind: 'organization_bound' as const,
    project_scoping_mode: false,
    allow_partial_grants: false,
  }) satisfies platformComponents['schemas']['OAuthAppResponse_Output']

export async function ownedApp(userId: string, slug: string, id: string, write = false) {
  const org = await membership(userId, slug, write ? ['owner'] : undefined)
  const [app] = await sql<
    AppRow[]
  >`select * from openstead.oauth_apps where id=${z.string().uuid().parse(id)} and organization_id=${org.id}`
  if (!app) throw new HTTPException(404, { message: 'Application not found.' })
  return { app, org }
}

export const oauthApps = new Hono<Env>()
// Client credentials and consent belong to interactive account owners, never delegated applications.
oauthApps.use('/:slug/oauth/*', authenticate, async (c, next) => {
  if (c.get('authKind') !== 'session')
    throw new HTTPException(403, { message: 'Sign in to manage applications.' })
  await next()
})

oauthApps.get('/:slug/oauth/apps', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'))
  const type = z.enum(['published', 'authorized']).parse(c.req.query('type') ?? 'published')
  if (type === 'published') {
    const apps = await sql<
      AppRow[]
    >`select * from openstead.oauth_apps where organization_id=${org.id} order by created_at,id`
    return c.json(apps.map(appResponse))
  }
  const apps = await sql<
    (AppRow & {
      grant_id: string
      approved_at: Date
      approved_scopes: OAuthScope[]
      publisher: string
    })[]
  >`
    select a.*,g.id as grant_id,g.approved_at,g.scopes as approved_scopes,o.name as publisher
    from openstead.oauth_grants g join openstead.oauth_apps a on a.id=g.app_id join openstead.organizations o on o.id=a.organization_id
    where g.organization_id=${org.id} order by g.approved_at,g.id`
  return c.json(
    apps.map((app) => ({
      ...appResponse(app),
      id: app.grant_id,
      app_id: app.id,
      authorized_at: app.approved_at.toISOString(),
      approved_scopes: app.approved_scopes,
      created_by: app.publisher,
    }))
  )
})

oauthApps.post('/:slug/oauth/apps', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'), ['owner'])
  const body = appBody.parse(await c.req.json())
  const id = randomUUID(),
    clientId = 'openstead_app_' + randomToken(),
    secret = 'openstead_secret_' + randomToken()
  await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [owner] =
      await tx`select 1 from openstead.memberships where organization_id=${org.id} and user_id=${c.get('account').id} and role='owner'`
    if (!owner)
      throw new HTTPException(403, { message: 'Only an owner can register applications.' })
    const [{ count }] = await tx<
      { count: number }[]
    >`select count(*)::int as count from openstead.oauth_apps where organization_id=${org.id}`
    if (count >= 20)
      throw new HTTPException(409, {
        message: 'You can register up to 20 applications per organization.',
      })
    await tx`insert into openstead.oauth_apps(id,organization_id,client_id,name,website,icon,scopes,redirect_uris)
      values(${id},${org.id},${clientId},${body.name},${body.website},${body.icon ?? null},${body.scopes},${body.redirect_uris})`
    await tx`insert into openstead.oauth_client_secrets(id,app_id,secret_hash,alias,created_by)
      values(${randomUUID()},${id},${tokenHash(secret)},${secret.slice(-6)},${c.get('account').id})`
    await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${c.get('account').id},${org.id},'oauth.app_created')`
  })
  return c.json(
    {
      id,
      client_id: clientId,
      client_secret: secret,
      client_secret_expires_at: 0,
      redirect_uris: body.redirect_uris,
    } satisfies platformComponents['schemas']['CreateOAuthAppResponse_Output'],
    201
  )
})

oauthApps.put('/:slug/oauth/apps/:id', async (c) => {
  const { app, org } = await ownedApp(
    c.get('account').id,
    c.req.param('slug'),
    c.req.param('id'),
    true
  )
  const body = appBody.parse(await c.req.json())
  await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [owner] =
      await tx`select 1 from openstead.memberships where organization_id=${org.id} and user_id=${c.get('account').id} and role='owner'`
    if (!owner) throw new HTTPException(403, { message: 'Only an owner can update applications.' })
    const [current] = await tx<
      AppRow[]
    >`select * from openstead.oauth_apps where id=${app.id} for update`
    if (!current) throw new HTTPException(404, { message: 'Application not found.' })
    const changed =
      JSON.stringify([...body.scopes].sort()) !== JSON.stringify([...current.scopes].sort()) ||
      JSON.stringify(body.redirect_uris) !== JSON.stringify(current.redirect_uris)
    const updated =
      await tx`update openstead.oauth_apps set name=${body.name},website=${body.website},icon=${body.icon ?? null},scopes=${body.scopes},redirect_uris=${body.redirect_uris} where id=${app.id} returning id`
    if (!updated.length) throw new HTTPException(404, { message: 'Application not found.' })
    // Existing consent must never silently expand after a publisher changes the app.
    if (changed) {
      await tx`delete from openstead.oauth_grants where app_id=${app.id}`
      await tx`delete from openstead.oauth_requests where app_id=${app.id}`
    }
    await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${c.get('account').id},${org.id},'oauth.app_updated')`
  })
  return c.json({
    ...appResponse(app),
    ...body,
    created_at: app.created_at.toISOString(),
    grant_kind: 'organization_bound' as const,
    project_scoping_mode: false,
    allow_partial_grants: false,
  })
})

oauthApps.delete('/:slug/oauth/apps/:id', async (c) => {
  const { app, org } = await ownedApp(
    c.get('account').id,
    c.req.param('slug'),
    c.req.param('id'),
    true
  )
  await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [owner] =
      await tx`select 1 from openstead.memberships where organization_id=${org.id} and user_id=${c.get('account').id} and role='owner'`
    if (!owner) throw new HTTPException(403, { message: 'Only an owner can delete applications.' })
    await tx`delete from openstead.oauth_apps where id=${app.id}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${c.get('account').id},${org.id},'oauth.app_deleted')`
  })
  return c.json(appResponse(app))
})

oauthApps.post('/:slug/oauth/apps/:id/revoke', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'), ['owner'])
  const id = z.string().uuid().parse(c.req.param('id'))
  const revoked = await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [owner] =
      await tx`select 1 from openstead.memberships where organization_id=${org.id} and user_id=${c.get('account').id} and role='owner'`
    if (!owner)
      throw new HTTPException(403, { message: 'Only an owner can revoke organization access.' })
    const [grant] =
      await tx`delete from openstead.oauth_grants where id=${id} and organization_id=${org.id} returning app_id`
    if (!grant) throw new HTTPException(404, { message: 'Authorization not found.' })
    await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${c.get('account').id},${org.id},'oauth.grant_revoked')`
    return grant
  })
  const [app] = await sql<AppRow[]>`select * from openstead.oauth_apps where id=${revoked.app_id}`
  return c.json({ id, name: app?.name ?? 'Application', website: app?.website ?? '' })
})
