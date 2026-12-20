import type { platformComponents } from 'api-types'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, randomToken, tokenHash, type Env } from './security.ts'
import { tokenScopes } from './token-scopes.ts'
import { permissionMap } from './token-policy.ts'

export const tokens = new Hono<Env>()
tokens.get('/token-permissions', (c) => c.json(permissionMap()))
tokens.use('/profile/scoped-access-tokens', authenticate)
tokens.use('/profile/scoped-access-tokens/*', authenticate)
const columns = sql`id,name,token_alias,created_at,expires_at,last_used_at`
type TokenRow = {
  id: string
  name: string
  token_alias: string
  created_at: Date
  expires_at: Date | null
  last_used_at: Date | null
  permissions: string[]
  organization_ids: string[] | null
  project_refs: string[] | null
}
const summary = (row: TokenRow) => ({
  id: row.id,
  name: row.name,
  token_alias: row.token_alias,
  created_at: row.created_at.toISOString(),
  expires_at: row.expires_at?.toISOString() ?? null,
  last_used_at: row.last_used_at?.toISOString() ?? null,
})
tokens.get('/profile/scoped-access-tokens', async (c) => {
  const rows = await sql<
    TokenRow[]
  >`select ${columns} from openstead.scoped_access_tokens where user_id=${c.get('account').id} order by created_at desc`
  return c.json({
    tokens: rows.map(summary),
  } satisfies platformComponents['schemas']['GetScopedAccessTokensResponse_Output'])
})
tokens.get('/profile/scoped-access-tokens/:id', async (c) => {
  const id = z.string().uuid().parse(c.req.param('id'))
  const [row] = await sql<
    TokenRow[]
  >`select *,organization_ids::text[] from openstead.scoped_access_tokens where id=${id} and user_id=${c.get('account').id}`
  if (!row) throw new HTTPException(404, { message: 'Token not found.' })
  const organizations =
    row.organization_ids === null
      ? undefined
      : await sql<
          { slug: string }[]
        >`select slug from openstead.organizations where id::text=any(${row.organization_ids})`
  return c.json({
    ...summary(row),
    permissions: row.permissions,
    scope:
      row.project_refs !== null
        ? 'project'
        : row.organization_ids !== null
          ? 'organization'
          : 'user',
    ...(organizations ? { organization_slugs: organizations.map((o) => o.slug) } : {}),
    ...(row.project_refs !== null ? { project_refs: row.project_refs } : {}),
  } satisfies platformComponents['schemas']['GetScopedAccessTokenResponse_Output'])
})
tokens.post('/profile/scoped-access-tokens', async (c) => {
  if (c.req.header('authorization')?.startsWith('Bearer openstead_'))
    throw new HTTPException(403, {
      message: 'Sign in through your browser to create scoped tokens.',
    })
  const body = z
    .object({
      name: z.string().trim().min(1).max(100),
      permissions: z.array(z.enum(tokenScopes)).min(1).max(tokenScopes.length),
      expires_at: z.string().datetime().optional(),
      organization_slugs: z.array(z.string().min(1).max(100)).min(1).max(100).optional(),
      project_refs: z.array(z.string().min(1)).min(1).optional(),
    })
    .strict()
    .parse(await c.req.json())
  if (body.organization_slugs && body.project_refs)
    throw new HTTPException(400, { message: 'Choose organizations or projects, not both.' })
  if (body.project_refs)
    throw new HTTPException(400, {
      message:
        'Create a project before selecting project access. Project provisioning is not available yet.',
    })
  const expires = body.expires_at ? new Date(body.expires_at) : null
  if (expires && expires.getTime() <= Date.now())
    throw new HTTPException(400, { message: 'Choose a future expiration date.' })
  const permissions = [...new Set(body.permissions)]
  let organizationIds: string[] | null = null
  if (body.organization_slugs) {
    const slugs = [...new Set(body.organization_slugs)]
    const orgs = await sql<
      { id: string; role: string }[]
    >`select o.id::text,m.role from openstead.organizations o join openstead.memberships m on m.organization_id=o.id where m.user_id=${c.get('account').id} and o.slug=any(${slugs})`
    if (orgs.length !== slugs.length)
      throw new HTTPException(404, { message: 'Organization not found.' })
    organizationIds = orgs.map((o) => o.id)
  }
  const token = 'openstead_pat_' + randomToken()
  const [row] = await sql<
    TokenRow[]
  >`insert into openstead.scoped_access_tokens(id,user_id,name,token_hash,token_alias,permissions,organization_ids,expires_at) values(${randomUUID()},${c.get('account').id},${body.name},${tokenHash(token)},${token.slice(0, 20) + '…'},${permissions},${organizationIds},${expires}) returning *`
  await sql`insert into openstead.audit_events(user_id,action) values(${c.get('account').id},'account.scoped_token_created')`
  return c.json(
    {
      ...summary(row),
      token,
      permissions,
      ...(body.organization_slugs ? { organization_slugs: body.organization_slugs } : {}),
    } satisfies platformComponents['schemas']['CreateScopedAccessTokenResponse_Output'],
    201
  )
})
tokens.delete('/profile/scoped-access-tokens/:id', async (c) => {
  const id = z.string().uuid().parse(c.req.param('id'))
  const rows =
    await sql`delete from openstead.scoped_access_tokens where id=${id} and user_id=${c.get('account').id} returning id`
  if (!rows.length) throw new HTTPException(404, { message: 'Token not found.' })
  await sql`insert into openstead.audit_events(user_id,action) values(${c.get('account').id},'account.scoped_token_revoked')`
  return c.json({ success: true })
})
