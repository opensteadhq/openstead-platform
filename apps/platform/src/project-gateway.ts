import { projectPublicRequest } from './production-network.ts'
import { runtimeApiKey } from './project-api-key-token.ts'
export { runtimeApiKey } from './project-api-key-token.ts'
import { verifyProjectAuthToken } from './project-signing-token.ts'
import { presentProjectKey } from './project-api-keys.ts'
import { normalizeThirdPartyToken } from './project-third-party-auth.ts'
import { publicApiDocument } from './project-openapi.ts'
import { z } from 'zod'
import { recordApiMetric } from './project-overview.ts'
import { Hono, type Handler } from 'hono'
import { jwtVerify, SignJWT } from 'jose'
import { HTTPException } from 'hono/http-exception'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { checkProjectEdgeHealth } from './project-edge-runtime.ts'
import { openRuntimeSecrets } from './project-runtime.ts'
export const projectGateway = new Hono<Env>()
projectGateway.get('/project/:ref/', async (c) => {
  const ref = c.req.param('ref')
  if (!/^[a-f0-9]{20}$/.test(ref))
    throw new HTTPException(404, { message: 'Project not found.' })
  const [project] = await sql`select 1 from openstead.projects where ref=${ref} and status<>'REMOVED'`
  if (!project) throw new HTTPException(404, { message: 'Project not found.' })
  const { origin, pathPrefix } = projectPublicRequest(ref, c.req.url)
  const base = origin + pathPrefix
  c.header('X-Robots-Tag', 'noindex')
  return c.json({
    message: 'Openstead project API',
    auth: base + '/auth/v1',
    rest: base + '/rest/v1',
    graphql: base + '/graphql/v1',
    storage: base + '/storage/v1',
    functions: base + '/functions/v1',
  })
})
projectGateway.post('/platform/projects/:ref/api-keys/temporary', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'), true)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: c.get('cliMfaError') ?? 'Complete MFA verification.' })
  if (!p.runtime_secrets || p.status !== 'ACTIVE_HEALTHY')
    throw new HTTPException(409, { message: 'Wait for the project to be ready.' })
  const expiry = z.coerce
    .number()
    .int()
    .min(30)
    .max(3600)
    .parse(c.req.query('authorization_exp') ?? 60)
  const key = await new SignJWT({ role: 'service_role', ref: p.ref, iss: 'openstead-project' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt()
    .setExpirationTime(`${expiry}s`)
    .sign(new TextEncoder().encode(openRuntimeSecrets(p.runtime_secrets).jwtSecret))
  return c.json({ api_key: key })
})
projectGateway.get('/v1/projects/:ref/health', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  let restHealthy = false
  if (p.rest_port && p.status === 'ACTIVE_HEALTHY') {
    try {
      restHealthy = (
        await fetch(`http://127.0.0.1:${p.rest_port}/`, {
          signal: AbortSignal.timeout(2000),
        })
      ).ok
    } catch {}
  }
  let authHealthy = false
  if (p.auth_port && p.status === 'ACTIVE_HEALTHY') {
    try {
      authHealthy = (
        await fetch(`http://127.0.0.1:${p.auth_port}/health`, { signal: AbortSignal.timeout(2000) })
      ).ok
    } catch {}
  }
  let storageHealthy = false
  if (p.storage_port && p.status === 'ACTIVE_HEALTHY') {
    try {
      storageHealthy = (
        await fetch(`http://127.0.0.1:${p.storage_port}/status`, {
          signal: AbortSignal.timeout(2000),
        })
      ).ok
    } catch {}
  }
  let realtimeHealthy = false
  if (p.realtime_port && p.status === 'ACTIVE_HEALTHY') {
    try {
      realtimeHealthy = (
        await fetch(`http://127.0.0.1:${p.realtime_port}/healthcheck`, {
          signal: AbortSignal.timeout(2000),
        })
      ).ok
    } catch {}
  }
  const functionsStatus = await checkProjectEdgeHealth(p)
  return c.json([
    ...['db', 'rest', 'auth', 'storage', 'realtime'].map((name) => ({
      name,
      healthy:
        name === 'realtime'
          ? realtimeHealthy
          : name === 'storage'
            ? storageHealthy
            : name === 'auth'
              ? authHealthy
              : ['db', 'rest'].includes(name) && restHealthy,
      status:
        name === 'realtime'
          ? p.status === 'INACTIVE'
            ? 'DISABLED'
            : realtimeHealthy
              ? 'ACTIVE_HEALTHY'
              : p.realtime_port
                ? 'UNHEALTHY'
                : 'DISABLED'
          : name === 'storage'
            ? p.status === 'INACTIVE'
              ? 'DISABLED'
              : storageHealthy
                ? 'ACTIVE_HEALTHY'
                : 'UNHEALTHY'
            : name === 'auth'
              ? authHealthy
                ? 'ACTIVE_HEALTHY'
                : 'UNHEALTHY'
              : ['db', 'rest'].includes(name)
                ? restHealthy
                  ? 'ACTIVE_HEALTHY'
                  : p.status === 'COMING_UP'
                    ? 'COMING_UP'
                    : p.status === 'INACTIVE'
                      ? 'DISABLED'
                      : 'UNHEALTHY'
                : 'DISABLED',
      info:
        name === 'rest'
          ? {
              db_schema:
                p.runtime_secrets && openRuntimeSecrets(p.runtime_secrets).dataApi ? 'public' : '',
            }
          : {},
    })),
    { name: 'functions', healthy: functionsStatus === 'ACTIVE_HEALTHY', status: functionsStatus },
  ])
})
projectGateway.get('/v1/projects/:ref/api-keys', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: c.get('cliMfaError') ?? 'Complete MFA verification.' })
  if (!p.runtime_secrets)
    throw new HTTPException(409, { message: 'Project initialization failed.' })
  const secrets = openRuntimeSecrets(p.runtime_secrets),
    reveal = c.req.query('reveal') === 'true'
  if (reveal && !['owner', 'administrator'].includes(p.role))
    throw new HTTPException(403, {
      message: 'Only owners and administrators can reveal server credentials.',
    })
  const roles = ['anon', 'service_role'] as const
  return c.json([
    ...secrets.apiKeys.map((key) => presentProjectKey(key, reveal)),
    ...(await Promise.all(
      roles.map(async (role) => ({
        id: role,
        name: role,
        type: 'legacy',
        api_key:
          role === 'service_role' && !reveal
            ? ''
            : await runtimeApiKey(p.ref, role, secrets.jwtSecret),
        description:
          role === 'anon'
            ? 'Public Data API key. RLS policies apply.'
            : 'Server-only key. Bypasses RLS. Never expose it in a browser.',
      }))
    )),
  ])
})
projectGateway.get('/v1/projects/:ref/api-keys/:id', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  const id = c.req.param('id')
  const role = id === 'anon' || id === 'service_role' ? id : undefined
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: c.get('cliMfaError') ?? 'Complete MFA verification.' })
  const reveal = c.req.query('reveal') === 'true'
  if (role === 'service_role' && reveal && !['owner', 'administrator'].includes(p.role))
    throw new HTTPException(403, {
      message: 'Only owners and administrators can reveal server credentials.',
    })
  if (!p.runtime_secrets)
    throw new HTTPException(409, { message: 'Project credentials are unavailable.' })
  if (!role) {
    const key = openRuntimeSecrets(p.runtime_secrets).apiKeys.find((key) => key.id === id)
    if (!key) throw new HTTPException(404, { message: 'API key not found.' })
    if (key.type === 'secret' && reveal && !['owner', 'administrator'].includes(p.role))
      throw new HTTPException(403, {
        message: 'Only owners and administrators can reveal server credentials.',
      })
    return c.json(presentProjectKey(key, reveal))
  }
  return c.json({
    id: role,
    name: role,
    type: 'legacy',
    api_key:
      role === 'service_role' && !reveal
        ? ''
        : await runtimeApiKey(p.ref, role, openRuntimeSecrets(p.runtime_secrets).jwtSecret),
  })
})
const dataGateway: Handler<Env> = async (c) => {
  if (c.req.method === 'OPTIONS')
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers':
          'apikey,authorization,content-type,prefer,range,accept-profile,content-profile',
        'Access-Control-Allow-Methods': c.req.param('replicaId')
          ? 'GET,HEAD,OPTIONS'
          : 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS',
      },
    })
  const ref = z
    .string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(c.req.param('ref'))
  const [p] =
    await sql`select ref,status,rest_port,runtime_secrets from openstead.projects where ref=${ref}`
  if (!p?.runtime_secrets) throw new HTTPException(404, { message: 'Project not found.' })
  const runtimeSecret = openRuntimeSecrets(p.runtime_secrets)
  if (!runtimeSecret.dataApi)
    throw new HTTPException(503, {
      message: 'The Data API is disabled. Enable it in project settings.',
    })
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method))
    throw new HTTPException(405, { message: 'This Data API method is not supported.' })
  const jwtSecret = runtimeSecret.jwtSecret
  const apiKey = c.req.header('apikey')
  if (!apiKey) throw new HTTPException(401, { message: 'A project API key is required.' })
  try {
    const { payload } = await jwtVerify(apiKey, new TextEncoder().encode(jwtSecret), {
      algorithms: ['HS256'],
      issuer: 'openstead-project',
    })
    if (
      payload.ref !== c.req.param('ref') ||
      !['anon', 'service_role'].includes(String(payload.role))
    )
      throw Error('Invalid scope')
  } catch {
    throw new HTTPException(401, { message: 'Invalid project API key.' })
  }
  if (p.status !== 'ACTIVE_HEALTHY' || !p.rest_port)
    throw new HTTPException(503, { message: 'Project is not ready.' })
  const replicaId = c.req.param('replicaId')
  let restPort = p.rest_port
  if (replicaId) {
    const [r] =
      await sql`select * from openstead.project_replicas where project_ref=${p.ref} and identifier=${replicaId} and status<>'REMOVED'`
    if (!r) throw new HTTPException(404, { message: 'Replica endpoint not found.' })
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method))
      throw new HTTPException(405, {
        message:
          'Replica endpoints only accept read requests. Send writes to the primary endpoint.',
      })
    if (r.status !== 'ACTIVE_HEALTHY' || !r.rest_port)
      throw new HTTPException(503, {
        message:
          'The replica endpoint is unavailable. Use the primary endpoint or wait for replica recovery.',
      })
    restPort = r.rest_port
  }
  const prefix = replicaId
      ? `/project/${p.ref}/replicas/${replicaId}/rest/v1`
      : `/project/${p.ref}/rest/v1`,
    incoming = new URL(c.req.url),
    path = incoming.pathname.slice(prefix.length) || '/'
  const headers = new Headers()
  for (const name of [
    'accept',
    'content-type',
    'prefer',
    'range',
    'range-unit',
    'accept-profile',
    'content-profile',
    'if-match',
    'if-none-match',
  ]) {
    const value = c.req.header(name)
    if (value) headers.set(name, value)
  }
  let authorization = c.req.header('authorization') ?? 'Bearer ' + apiKey
  const bearer = authorization.replace(/^Bearer /, '')
  try {
    await jwtVerify(bearer, new TextEncoder().encode(jwtSecret), { algorithms: ['HS256'] })
  } catch {
    try {
      if (runtimeSecret.authSigningKey) {
        const payload = await verifyProjectAuthToken(bearer, p.ref, runtimeSecret)
        authorization =
          'Bearer ' +
          (await new SignJWT(payload)
            .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
            .sign(new TextEncoder().encode(jwtSecret)))
      } else authorization = 'Bearer ' + (await normalizeThirdPartyToken(p.ref, bearer, jwtSecret))
    } catch {
      try {
        authorization = 'Bearer ' + (await normalizeThirdPartyToken(p.ref, bearer, jwtSecret))
      } catch {
        throw new HTTPException(401, { message: 'Invalid application access token.' })
      }
    }
  }
  headers.set('authorization', authorization)
  let response: Response
  try {
    response = await fetch(`http://127.0.0.1:${restPort}${path}${incoming.search}`, {
      method: c.req.method,
      headers,
      body: ['GET', 'HEAD'].includes(c.req.method) ? undefined : await c.req.arrayBuffer(),
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
    })
  } catch {
    throw new HTTPException(503, {
      message: 'The Data API is unavailable. Wait and retry your request.',
    })
  }
  await recordApiMetric(ref, response.status)
  const output = new Headers()
  for (const name of [
    'content-type',
    'content-range',
    'range-unit',
    'preference-applied',
    'content-profile',
    'location',
    'etag',
    'vary',
  ]) {
    const value = response.headers.get(name)
    if (value) output.set(name, value)
  }
  const location = output.get('location')
  const { origin, pathPrefix } = projectPublicRequest(ref, c.req.url)
  const publicPrefix = prefix.replace(`/project/${ref}`, pathPrefix)
  if (location?.startsWith('/')) output.set('location', publicPrefix + location)
  output.set('Access-Control-Allow-Origin', '*')
  const body =
    path === '/' &&
    c.req.method === 'GET' &&
    response.ok &&
    response.headers.get('content-type')?.includes('openapi')
      ? JSON.stringify(publicApiDocument(await response.json(), new URL(publicPrefix, origin)))
      : response.body
  return new Response(c.req.method === 'HEAD' ? null : body, {
    status: response.status,
    headers: output,
  })
}
projectGateway.all('/project/:ref/rest/v1', dataGateway)
projectGateway.all('/project/:ref/rest/v1/*', dataGateway)
projectGateway.all('/project/:ref/replicas/:replicaId/rest/v1', dataGateway)
projectGateway.all('/project/:ref/replicas/:replicaId/rest/v1/*', dataGateway)
