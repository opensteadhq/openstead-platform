import { quotaState } from './quota-worker.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { normalizeThirdPartyToken } from './project-third-party-auth.ts'
import { jwtVerify } from 'jose'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { projectAdmin } from './project-connection-runtime.ts'
import { desiredConfig } from './project-api-config.ts'
import { openRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'

const bodySchema = z
  .object({
    query: z.string().min(1).max(60000),
    variables: z.record(z.unknown()).nullable().optional(),
    operationName: z.string().max(200).nullable().optional(),
    extensions: z.record(z.unknown()).optional(),
  })
  .strict()
export const projectGraphql = new Hono<Env>()
async function resolve(
  p: RuntimeProject,
  body: z.infer<typeof bodySchema>,
  role: string,
  claims: Record<string, unknown>,
  readOnly = false
) {
  if (p.status !== 'ACTIVE_HEALTHY' || !p.runtime_secrets)
    throw new HTTPException(503, { message: 'Resume the project before using GraphQL.' })
  const config = await desiredConfig(p)
  if (!config.db_schema)
    throw new HTTPException(503, { message: 'Enable the Data API before using GraphQL.' })
  const schemas = config.db_schema
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const db = projectAdmin(p)
  try {
    const [available] = await db`select 1 from pg_extension where extname='pg_graphql'`
    if (!available)
      throw new HTTPException(409, {
        message:
          'GraphQL requires the pg_graphql database extension. Use a GraphQL-enabled runtime.',
      })
    return await db.begin(async (tx) => {
      if (readOnly || (await quotaState(p.ref, 'DATABASE_SIZE')).blocked)
        await tx`set transaction read only`
      await tx`set local role ${tx(role)}`
      await tx`select set_config('request.jwt.claims',${JSON.stringify(claims)},true),set_config('search_path',${schemas.map((s) => '"' + s.replaceAll('"', '""') + '"').join(',')},true)`
      const [result] =
        await tx`select graphql.resolve(${body.query}::text,${tx.json(body.variables ?? {})}::jsonb,${body.operationName ?? null}::text,${tx.json(body.extensions ?? {})}::jsonb) as result`
      return result.result
    })
  } catch (error) {
    if (error instanceof HTTPException) throw error
    throw new HTTPException(400, {
      message:
        'GraphQL could not execute this operation. Check database permissions and the query, then retry.',
    })
  } finally {
    await db.end()
  }
}
projectGraphql.post('/platform/projects/:ref/api/graphql', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  const body = bodySchema.parse(await c.req.json())
  const authorization = c.req.header('x-graphql-authorization')
  let role = 'postgres',
    claims: Record<string, unknown> = { role: 'postgres' }
  if (
    authorization &&
    authorization !== c.req.header('authorization') &&
    authorization !== c.req.header('authorization')?.replace(/^Bearer /, '')
  ) {
    if (!p.runtime_secrets)
      throw new HTTPException(409, { message: 'Project credentials are unavailable.' })
    try {
      const { payload } = await jwtVerify(
        authorization.replace(/^Bearer /, ''),
        new TextEncoder().encode(openRuntimeSecrets(p.runtime_secrets).jwtSecret),
        { algorithms: ['HS256'] }
      )
      role = z.enum(['anon', 'authenticated', 'service_role']).parse(payload.role)
      claims = payload
      if (role === 'service_role' && !['owner', 'administrator'].includes(p.role))
        throw Error('Role unavailable')
    } catch {
      throw new HTTPException(401, { message: 'Invalid project role token.' })
    }
  }
  return c.json(await resolve(p, body, role, claims, p.role === 'readonly'))
})
projectGraphql.all('/project/:ref/graphql/v1', async (c) => {
  if (c.req.method === 'OPTIONS') return c.body(null, 204)
  if (c.req.method !== 'POST') {
    c.header('Allow', 'POST, OPTIONS')
    return c.json({ message: 'Use POST to execute a GraphQL operation.' }, 405)
  }
  const ref = z
    .string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(c.req.param('ref'))
  const [p] = await sql<RuntimeProject[]>`select * from openstead.projects where ref=${ref}`
  if (!p?.runtime_secrets) throw new HTTPException(404, { message: 'Project not found.' })
  const secret = openRuntimeSecrets(p.runtime_secrets).jwtSecret,
    key = c.req.header('apikey')
  if (!key) throw new HTTPException(401, { message: 'A project API key is required.' })
  let role: string, claims: Record<string, unknown>
  try {
    const { payload } = await jwtVerify(key, new TextEncoder().encode(secret), {
      algorithms: ['HS256'],
      issuer: 'openstead-project',
    })
    if (payload.ref !== ref || !['anon', 'service_role'].includes(String(payload.role)))
      throw Error('Scope mismatch')
    let token = c.req.header('authorization')?.replace(/^Bearer /, '') ?? key
    try {
      await jwtVerify(token, new TextEncoder().encode(secret), { algorithms: ['HS256'] })
    } catch {
      token = await normalizeThirdPartyToken(ref, token, secret)
    }
    const verified = await jwtVerify(token, new TextEncoder().encode(secret), {
      algorithms: ['HS256'],
    })
    role = z.enum(['anon', 'authenticated', 'service_role']).parse(verified.payload.role)
    claims = verified.payload
  } catch {
    throw new HTTPException(401, { message: 'Invalid project API credentials.' })
  }
  return c.json(await resolve(p, bodySchema.parse(await c.req.json()), role, claims))
})
