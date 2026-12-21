import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, randomToken, tokenHash, type Env } from './security.ts'
import { ownedApp } from './oauth-apps.ts'

type SecretRow = {
  id: string
  app_id: string
  alias: string
  created_by: string | null
  created_at: Date
  last_used_at: Date | null
}
const summary = (s: SecretRow) => ({
  id: s.id,
  oauth_app_id: s.app_id,
  client_secret_alias: s.alias,
  created_by: s.created_by ?? '',
  created_at: s.created_at.toISOString(),
  last_used_at: s.last_used_at?.toISOString() ?? null,
})
export const oauthSecrets = new Hono<Env>()
oauthSecrets.use('/:slug/oauth/*', authenticate, async (c, next) => {
  if (c.get('authKind') !== 'session')
    throw new HTTPException(403, { message: 'Sign in to manage client secrets.' })
  await next()
})
oauthSecrets.get('/:slug/oauth/apps/:id/client-secrets', async (c) => {
  const { app } = await ownedApp(c.get('account').id, c.req.param('slug'), c.req.param('id'), true)
  const rows = await sql<
    SecretRow[]
  >`select id,app_id,alias,created_by,created_at,last_used_at from openstead.oauth_client_secrets where app_id=${app.id} order by created_at,id`
  return c.json({ client_secrets: rows.map(summary) })
})
oauthSecrets.post('/:slug/oauth/apps/:id/client-secrets', async (c) => {
  const { app, org } = await ownedApp(
    c.get('account').id,
    c.req.param('slug'),
    c.req.param('id'),
    true
  )
  const secret = 'openstead_secret_' + randomToken()
  const row = await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [owner] =
      await tx`select 1 from openstead.memberships where organization_id=${org.id} and user_id=${c.get('account').id} and role='owner'`
    if (!owner)
      throw new HTTPException(403, { message: 'Only an owner can generate client secrets.' })
    const [{ count }] = await tx<
      { count: number }[]
    >`select count(*)::int as count from openstead.oauth_client_secrets where app_id=${app.id}`
    if (count >= 5)
      throw new HTTPException(409, {
        message: 'You can only have up to 5 client secrets. Delete an unused secret first.',
      })
    const [created] = await tx<
      SecretRow[]
    >`insert into openstead.oauth_client_secrets(id,app_id,secret_hash,alias,created_by) values(${randomUUID()},${app.id},${tokenHash(secret)},${secret.slice(-6)},${c.get('account').id}) returning *`
    await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${c.get('account').id},${org.id},'oauth.secret_created')`
    return created
  })
  return c.json({ ...summary(row), client_secret: secret }, 201)
})
oauthSecrets.delete('/:slug/oauth/apps/:id/client-secrets/:secretId', async (c) => {
  const { app, org } = await ownedApp(
    c.get('account').id,
    c.req.param('slug'),
    c.req.param('id'),
    true
  )
  const id = z.string().uuid().parse(c.req.param('secretId'))
  await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [owner] =
      await tx`select 1 from openstead.memberships where organization_id=${org.id} and user_id=${c.get('account').id} and role='owner'`
    if (!owner)
      throw new HTTPException(403, { message: 'Only an owner can delete client secrets.' })
    const [{ count }] = await tx<
      { count: number }[]
    >`select count(*)::int as count from openstead.oauth_client_secrets where app_id=${app.id}`
    if (count <= 1)
      throw new HTTPException(409, {
        message: 'Generate a replacement before deleting the last client secret.',
      })
    const rows =
      await tx`delete from openstead.oauth_client_secrets where id=${id} and app_id=${app.id} returning id`
    if (!rows.length) throw new HTTPException(404, { message: 'Client secret not found.' })
    await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${c.get('account').id},${org.id},'oauth.secret_deleted')`
  })
  return c.body(null, 204)
})
