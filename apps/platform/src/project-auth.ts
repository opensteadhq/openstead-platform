import { admitActiveUser, issuedAuthUser } from './quota-active-users.ts'
import { consumeQuota } from './quota-consumption.ts'
import { recordAuthRequest } from './project-auth-analytics.ts'
import { prepareAuthHooks } from './project-auth-hooks.ts'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { jwtVerify } from 'jose'
import { z } from 'zod'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { sql } from './database.ts'
import { openRuntimeSecrets, sealRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'
import { runtimeApiKey } from './project-gateway.ts'
import {
  parseAuthConfigPatch,
  authConfigResponse,
  EMAIL_TYPES,
  validateAuthConfig,
} from './project-auth-config.ts'
import { ensureProjectAuth, projectAuthConfig } from './project-auth-runtime.ts'

export const projectAuth = new Hono<Env>()
const id = z.string().uuid()
async function authorize(c: Context<Env>, write = true) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (p.status !== 'ACTIVE_HEALTHY')
    throw new HTTPException(409, { message: 'Wait until the project is running.' })
  return p
}
async function upstream(p: RuntimeProject, path: string, method: string, body?: unknown) {
  if (!p.auth_port || !p.runtime_secrets)
    throw new HTTPException(503, {
      message: 'Project Auth is not running. Restart the project to initialize it.',
    })
  const secret = openRuntimeSecrets(p.runtime_secrets)
  if (method === 'POST' && path === '/invite') await consumeQuota(p.ref, 'AUTH_EMAILS', 1)
  try {
    return await fetch(`http://127.0.0.1:${p.auth_port}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${await runtimeApiKey(p.ref, 'service_role', secret.jwtSecret)}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
      redirect: 'manual',
    })
  } catch {
    throw new HTTPException(502, { message: 'Project Auth could not be reached. Try again.' })
  }
}
async function relay(response: Response) {
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    const error = z
      .object({
        message: z.string().optional(),
        msg: z.string().optional(),
        error_description: z.string().optional(),
      })
      .parse(body)
    return new Response(
      JSON.stringify({
        message:
          error.message ??
          error.msg ??
          error.error_description ??
          'Project Auth could not complete this operation.',
      }),
      {
        status: response.status,
        headers: { 'Content-Type': 'application/json' },
      }
    )
  }
  return new Response(await response.text(), {
    status: response.status,
    headers: { 'Content-Type': response.headers.get('content-type') ?? 'application/json' },
  })
}
projectAuth.get('/platform/auth/:ref/config', authenticate, async (c) => {
  const p = await authorize(c, false)
  const result = authConfigResponse(await projectAuthConfig(p))
  if (
    !['owner', 'administrator'].includes(p.role) ||
    (c.get('tokenGrant') && !c.get('tokenGrant')!.permissions.includes('auth_config_write'))
  ) {
    for (const key of Object.keys(result)) {
      if (/(?:SECRETS?|AUTH_TOKEN|ACCESS_KEY|API_KEY|SMTP_PASS|SMS_TEST_OTP)$/.test(key))
        Reflect.set(result, key, '')
    }
  }
  return c.json(result)
})
async function updateConfig(c: Context<Env>, input: unknown) {
  const initial = await authorize(c)
  const patch = parseAuthConfigPatch(input)
  const connection = await sql.reserve()
  const lock = 'project-auth:' + initial.ref
  await connection`select pg_advisory_lock(hashtext(${lock}))`
  try {
    const p = await authorize(c)
    const current = await projectAuthConfig(p)
    let desired
    try {
      desired = validateAuthConfig({ ...current, ...patch })
    } catch (error) {
      throw new HTTPException(400, {
        message: error instanceof Error ? error.message : 'Invalid Auth configuration.',
      })
    }
    await prepareAuthHooks(p, desired)
    const [latest] = await sql<
      { runtime_secrets: string }[]
    >`select runtime_secrets from openstead.projects where ref=${p.ref}`
    const secrets = openRuntimeSecrets(latest.runtime_secrets)
    await sql`update openstead.projects set runtime_secrets=${sealRuntimeSecrets({ ...secrets, authConfig: desired })},updated_at=now() where ref=${p.ref}`
    try {
      await ensureProjectAuth(p, desired)
    } catch (error) {
      const [saved] = await sql<
        { runtime_secrets: string }[]
      >`select runtime_secrets from openstead.projects where ref=${p.ref}`
      await sql`update openstead.projects set runtime_secrets=${sealRuntimeSecrets({ ...openRuntimeSecrets(saved.runtime_secrets), authConfig: current })} where ref=${p.ref}`
      throw error
    }
    await sql`insert into openstead.audit_events(user_id,organization_id,action) values(${c.get('account').id},${p.organization_id},'project.auth_config_updated')`
    return c.json(authConfigResponse(desired))
  } finally {
    await connection`select pg_advisory_unlock(hashtext(${lock}))`
    connection.release()
  }
}
projectAuth.patch('/platform/auth/:ref/config', authenticate, async (c) =>
  updateConfig(c, await c.req.json())
)
projectAuth.patch('/platform/auth/:ref/config/hooks', authenticate, async (c) => {
  const body = z.record(z.unknown()).parse(await c.req.json())
  if (
    Object.keys(body).some(
      (key) =>
        !/^HOOK_(MFA_VERIFICATION_ATTEMPT|PASSWORD_VERIFICATION_ATTEMPT|CUSTOM_ACCESS_TOKEN|SEND_SMS|SEND_EMAIL|BEFORE_USER_CREATED|AFTER_USER_CREATED)_(ENABLED|URI|SECRETS)$/.test(
          key
        )
    )
  )
    throw new HTTPException(400, { message: 'Supply only hook configuration fields.' })
  return updateConfig(c, body)
})
projectAuth.post('/platform/auth/:ref/users', authenticate, async (c) => {
  const p = await authorize(c)
  const body = z
    .object({
      email: z.string().email(),
      password: z.string().min(6).max(1024),
      email_confirm: z.boolean().default(false),
    })
    .strict()
    .parse(await c.req.json())
  return relay(await upstream(p, '/admin/users', 'POST', body))
})
projectAuth.patch('/platform/auth/:ref/users/:id', authenticate, async (c) => {
  const p = await authorize(c)
  const body = z
    .object({ ban_duration: z.string().regex(/^(none|[0-9]{1,7}h)$/) })
    .strict()
    .parse(await c.req.json())
  return relay(await upstream(p, '/admin/users/' + id.parse(c.req.param('id')), 'PUT', body))
})
projectAuth.delete('/platform/auth/:ref/users/:id', authenticate, async (c) => {
  const p = await authorize(c)
  return relay(await upstream(p, '/admin/users/' + id.parse(c.req.param('id')), 'DELETE'))
})
projectAuth.delete('/platform/auth/:ref/users/:id/factors', authenticate, async (c) => {
  const p = await authorize(c),
    userId = id.parse(c.req.param('id'))
  const result = await upstream(p, `/admin/users/${userId}`, 'GET')
  if (!result.ok) return relay(result)
  const user = z
    .object({ factors: z.array(z.object({ id })).optional() })
    .parse(await result.json())
  for (const factor of user.factors ?? []) {
    const response = await upstream(p, `/admin/users/${userId}/factors/${factor.id}`, 'DELETE')
    if (!response.ok) return relay(response)
  }
  return c.json({})
})
for (const endpoint of ['invite', 'recover', 'magiclink', 'otp'] as const) {
  projectAuth.post('/platform/auth/:ref/' + endpoint, authenticate, async (c) => {
    const p = await authorize(c)
    const body = z
      .object({ email: z.string().email() })
      .strict()
      .parse(await c.req.json())
    return relay(await upstream(p, '/' + endpoint, 'POST', body))
  })
}
projectAuth.post('/platform/auth/:ref/templates/:template/reset', authenticate, async (c) => {
  await authorize(c)
  const type = z.enum(EMAIL_TYPES).parse(c.req.param('template').replaceAll('-', '_').toUpperCase())
  return projectAuth.request(`/platform/auth/${c.req.param('ref')}/config`, {
    method: 'PATCH',
    headers: { Authorization: c.req.header('authorization')!, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      [`MAILER_SUBJECTS_${type}`]: '',
      [`MAILER_TEMPLATES_${type}_CONTENT`]: '',
    }),
  })
})
projectAuth.get('/project/:ref/auth/templates/:type', async (c) => {
  const type = z.enum(EMAIL_TYPES).parse(c.req.param('type').toUpperCase())
  const [p] = await sql<
    RuntimeProject[]
  >`select * from openstead.projects where ref=${c.req.param('ref')} and status<>'REMOVED'`
  if (!p) throw new HTTPException(404, { message: 'Project not found.' })
  const config = await projectAuthConfig(p)
  return c.text(config[`MAILER_TEMPLATES_${type}_CONTENT`], 200, {
    'Content-Security-Policy': "default-src 'none'; sandbox",
  })
})
projectAuth.all('/project/:ref/auth/v1/*', async (c) => {
  const ref = z
    .string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(c.req.param('ref'))
  const [p] = await sql<
    RuntimeProject[]
  >`select * from openstead.projects where ref=${ref} and status='ACTIVE_HEALTHY'`
  if (!p?.runtime_secrets || !p.auth_port)
    throw new HTTPException(503, { message: 'Project Auth is unavailable.' })
  const secret = openRuntimeSecrets(p.runtime_secrets)
  const subpath = c.req.path.slice(`/project/${ref}/auth/v1`.length)
  const publicPaths = new Set([
    '/health',
    '/settings',
    '/authorize',
    '/callback',
    '/verify',
    '/.well-known/jwks.json',
    '/.well-known/openid-configuration',
    '/.well-known/oauth-authorization-server',
    '/oauth/authorize',
    '/oauth/token',
    '/oauth/clients/register',
    '/oauth/userinfo',
  ])
  let service = false
  if (!publicPaths.has(subpath)) {
    try {
      const key = c.req.header('apikey') ?? ''
      const { payload } = await jwtVerify(key, new TextEncoder().encode(secret.jwtSecret), {
        algorithms: ['HS256'],
        issuer: 'openstead-project',
      })
      if (payload.ref !== ref || !['anon', 'service_role'].includes(String(payload.role)))
        throw Error('key')
      service = payload.role === 'service_role'
    } catch {
      throw new HTTPException(401, { message: 'A valid project API key is required.' })
    }
  }
  if (subpath.startsWith('/admin') && !service)
    throw new HTTPException(403, { message: 'A server-only API key is required.' })
  if (c.req.method === 'POST' && /^\/(signup|recover|otp|resend|invite)$/.test(subpath))
    await consumeQuota(ref, 'AUTH_EMAILS', 1)
  const headers = new Headers({
    'Content-Type': c.req.header('content-type') ?? 'application/json',
  })
  for (const key of ['authorization', 'cookie', 'x-client-info']) {
    const value = c.req.header(key)
    if (value) headers.set(key, value)
  }
  const url = new URL(c.req.url)
  let response
  try {
    response = await fetch(`http://127.0.0.1:${p.auth_port}${subpath}${url.search}`, {
      method: c.req.method,
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(35000),
      body: ['GET', 'HEAD'].includes(c.req.method) ? undefined : await c.req.text(),
    })
  } catch {
    throw new HTTPException(502, { message: 'Project Auth could not be reached.' })
  }
  if (response.ok || response.status === 302 || response.status === 303) {
    const sessionBody = response.headers.get('content-type')?.includes('application/json')
      ? await response
          .clone()
          .json()
          .catch(() => ({}))
      : {}
    const userId = issuedAuthUser(sessionBody, response.headers.get('location'))
    if (userId) await admitActiveUser(ref, userId)
  }
  await recordAuthRequest(
    ref,
    subpath,
    c.req.method,
    response.status,
    response.headers.get('x-sb-error-code') ?? ''
  ).catch(() => console.error('Auth request metrics could not be recorded.'))
  const resultHeaders = new Headers()
  for (const name of ['content-type', 'location', 'x-sb-error-code']) {
    const value = response.headers.get(name)
    if (value) resultHeaders.set(name, value)
  }
  for (const cookie of response.headers.getSetCookie()) resultHeaders.append('set-cookie', cookie)
  return new Response(response.body, { status: response.status, headers: resultHeaders })
})
