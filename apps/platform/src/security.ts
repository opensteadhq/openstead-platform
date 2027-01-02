import { activeCliSession, cliMfaRoute } from './cli-mfa.ts'
import { enforceToken, type TokenGrant } from './token-policy.ts'
import { createHash, randomBytes } from 'node:crypto'
import { jwtVerify } from 'jose'
import { createMiddleware } from 'hono/factory'
import type { Context, Next } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { config } from './config.ts'
import { sql } from './database.ts'
import { oauthPermissions } from './oauth-policy.ts'

export type Account = { id: string; email: string }
export type Env = {
  Variables: {
    account: Account
    tokenGrant?: TokenGrant
    mfaVerified?: boolean
    cliMfaError?: string
    verifiedSessionId?: string
    authKind?: 'session' | 'token'
  }
}
export const roles = [
  { id: 1, key: 'owner', name: 'Owner' },
  { id: 2, key: 'administrator', name: 'Administrator' },
  { id: 3, key: 'developer', name: 'Developer' },
  { id: 4, key: 'readonly', name: 'Read-only' },
] as const
export type Role = (typeof roles)[number]['key']
export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')
export const randomToken = () => randomBytes(32).toString('base64url')

async function continueWithOrganizationPolicy(c: Context<Env>, next: Next, hasMfaSession = false) {
  const path = new URL(c.req.url).pathname
  const match = path.match(/^\/platform\/organizations\/([^/]+)(\/.*)?$/)
  // Discovery stays available so a blocked member can reach the existing MFA setup screen.
  if (match && !(c.req.method === 'GET' && !match[2])) {
    const [org] = await sql<{ mfa_enforced: boolean }[]>`
      select o.mfa_enforced from openstead.organizations o
      join openstead.memberships m on m.organization_id=o.id
      where o.slug=${decodeURIComponent(match[1])} and m.user_id=${c.get('account').id}`
    if (org?.mfa_enforced && !hasMfaSession)
      throw new HTTPException(403, {
        message:
          'Set up MFA and complete verification to access this organization. Use an MFA-verified session instead of an access token.',
      })
  }
  await next()
}

export const authenticate = createMiddleware<Env>(async (c, next) => {
  const header = c.req.header('authorization')
  if (!header?.startsWith('Bearer '))
    throw new HTTPException(401, { message: 'Sign in to continue.' })
  if (header.startsWith('Bearer openstead_oauth_')) {
    const [token] = await sql<
      { user_id: string; email: string; organization_id: string; scopes: string[] }[]
    >`
      select g.user_id,u.email,g.organization_id::text,t.scopes from openstead.oauth_tokens t
      join openstead.oauth_grants g on g.id=t.grant_id
      join auth.users u on u.id=g.user_id
      join openstead.memberships m on m.organization_id=g.organization_id and m.user_id=g.user_id
      where t.access_hash=${tokenHash(header.slice(7))} and t.revoked_at is null
        and t.access_expires_at>now() and m.role='owner' and u.deleted_at is null
        and u.email_confirmed_at is not null and (u.banned_until is null or u.banned_until<now())`
    if (!token)
      throw new HTTPException(401, { message: 'Application access expired or was revoked.' })
    const grant = {
      permissions: oauthPermissions(token.scopes),
      organizationIds: [token.organization_id],
      projectRefs: null,
    }
    c.set('account', { id: token.user_id, email: token.email })
    c.set('authKind', 'token')
    c.set('tokenGrant', grant)
    await enforceToken(c, grant)
    return continueWithOrganizationPolicy(c, next)
  }
  if (header.startsWith('Bearer openstead_cli_')) {
    const [user] = await sql<{ id: string; email: string; cli_org_id: string | null; cli_permissions: string[] | null; cli_mfa_session_id: string | null; enrolled: boolean }[]>`
      select u.id,u.email,t.cli_org_id::text,t.cli_permissions,t.cli_mfa_session_id,
        exists(select 1 from auth.mfa_factors f where f.user_id=u.id and f.status='verified') as enrolled
      from openstead.access_tokens t join auth.users u on u.id=t.user_id
      where t.token_hash in (${tokenHash(header.slice(7))},${'org:' + tokenHash(header.slice(7))}) and (t.expires_at is null or t.expires_at>now())
      and u.email_confirmed_at is not null and u.deleted_at is null
      and (u.banned_until is null or u.banned_until<now())`
    if (!user)
      throw new HTTPException(401, { message: 'CLI token expired or revoked. Sign in again.' })

    c.set('account', { id: user.id, email: user.email })
    c.set('authKind', 'token')
    if (user.cli_org_id !== null || user.cli_permissions !== null) {
      if (!user.cli_org_id || !user.cli_permissions ||
          !/^\/v1\/projects\/[a-f0-9]{20}\/(functions|secrets|database\/migrations)(\/|$)/.test(c.req.path))
        throw new HTTPException(403, { message: 'This binding only permits approved CLI operations.' })
      const grant = { organizationIds: [user.cli_org_id], projectRefs: null, permissions: user.cli_permissions }
      c.set('tokenGrant', grant)
      await enforceToken(c, grant)
    }
    await sql`update openstead.access_tokens set last_used_at=now() where token_hash=${(user.cli_org_id ? 'org:' : '') + tokenHash(header.slice(7))}`
    if (!user.enrolled) {
      c.set('cliMfaError', 'Set up MFA on your Openstead dashboard account before running openstead login again.')
    } else if (!user.cli_mfa_session_id) {
      c.set('cliMfaError', 'This CLI token was issued without MFA. Verify MFA in the dashboard and run openstead login again.')
    } else if (cliMfaRoute(c.req.path, c.req.method, c.req.query('reveal'))) {
      c.set('cliMfaError', 'The linked MFA session or factor is no longer valid. Verify MFA and run openstead login again.')
      c.set('mfaVerified', await activeCliSession(sql, user.id, user.cli_mfa_session_id))
    }
    return continueWithOrganizationPolicy(c, next)
  }
  if (header.startsWith('Bearer openstead_pat_')) {
    const [token] = await sql<
      {
        id: string
        user_id: string
        email: string
        permissions: string[]
        organization_ids: string[] | null
        project_refs: string[] | null
      }[]
    >`
      select t.id,t.user_id,u.email,t.permissions,t.organization_ids::text[],t.project_refs
      from openstead.scoped_access_tokens t join auth.users u on u.id=t.user_id
      where t.token_hash=${tokenHash(header.slice(7))} and (t.expires_at is null or t.expires_at>now())
        and u.email_confirmed_at is not null and u.deleted_at is null
        and (u.banned_until is null or u.banned_until<now())`
    if (!token) throw new HTTPException(401, { message: 'Token expired or revoked.' })
    const grant = {
      permissions: token.permissions,
      organizationIds: token.organization_ids,
      projectRefs: token.project_refs,
    }
    c.set('account', { id: token.user_id, email: token.email })
    c.set('tokenGrant', grant)
    c.set('authKind', 'token')
    await enforceToken(c, grant)
    await sql`update openstead.scoped_access_tokens set last_used_at=now() where id=${token.id}`
    return continueWithOrganizationPolicy(c, next)
  }
  let claims: { sub: string; sessionId: string; aal: unknown }
  try {
    const { payload } = await jwtVerify(
      header.slice(7),
      new TextEncoder().encode(config.AUTH_JWT_SECRET),
      {
        algorithms: ['HS256'],
        audience: 'authenticated',
        issuer: config.AUTH_ISSUER,
      }
    )
    if (!payload.sub || typeof payload.session_id !== 'string') throw new Error('Missing session')
    claims = { sub: payload.sub, sessionId: payload.session_id, aal: payload.aal }
  } catch {
    throw new HTTPException(401, { message: 'Your session has expired. Please sign in again.' })
  }
  const [user] = await sql<{ id: string; email: string; requires_mfa: boolean }[]>`
    select u.id,u.email,exists(select 1 from auth.mfa_factors f where f.user_id=u.id and f.status='verified') as requires_mfa from auth.users u join auth.sessions s on s.user_id=u.id
    where u.id=${claims.sub} and s.id=${claims.sessionId}
    and (s.not_after is null or s.not_after>now())
    and u.email_confirmed_at is not null and u.deleted_at is null
    and (u.banned_until is null or u.banned_until < now())`
  if (!user)
    throw new HTTPException(401, { message: 'Your session has expired. Please sign in again.' })
  if (user.requires_mfa && claims.aal !== 'aal2')
    throw new HTTPException(403, { message: 'Complete multi-factor authentication to continue.' })
  c.set('account', { id: user.id, email: user.email })
  c.set('authKind', 'session')
  if (user.requires_mfa && claims.aal === 'aal2') c.set('verifiedSessionId', claims.sessionId)
  c.set('mfaVerified', user.requires_mfa && claims.aal === 'aal2')
  await continueWithOrganizationPolicy(c, next, user.requires_mfa && claims.aal === 'aal2')
})

export async function membership(userId: string, slug: string, allowed?: readonly Role[]) {
  const [row] = await sql<
    {
      id: number
      slug: string
      name: string
      role: Role
      billing_email: string
      mfa_enforced: boolean
      opt_in_tags: string[]
      overage_enabled?: boolean
      subscription_status?: string | null
      billing_plan?: 'free' | 'pro' | 'team' | 'enterprise' | 'platform'
      stripe_customer_id?: string | null
      subscription_id?: string | null
      spend_cap?: boolean
    }[]
  >`
    select o.id,o.slug,o.name,o.billing_email,o.mfa_enforced,o.opt_in_tags,m.role,b.plan as billing_plan,b.stripe_customer_id,b.subscription_id,b.spend_cap,b.overage_enabled,b.subscription_status from openstead.organizations o
    join openstead.memberships m on m.organization_id=o.id
    left join openstead.billing_accounts b on b.organization_id=o.id
    where o.slug=${slug} and m.user_id=${userId}`
  if (!row) throw new HTTPException(404, { message: 'Organization not found.' })
  if (allowed && !allowed.includes(row.role))
    throw new HTTPException(403, { message: 'You do not have permission to perform this action.' })
  return row
}

export const adminRoles = ['owner', 'administrator'] as const
export function roleFromId(id: number): Role {
  const role = roles.find((r) => r.id === id)
  if (!role) throw new HTTPException(400, { message: 'Choose a valid organization role.' })
  return role.key
}
