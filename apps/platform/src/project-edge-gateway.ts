import { recordEdgeInvocation } from './project-edge-telemetry.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { jwtVerify, importJWK } from 'jose'
import { sql } from './database.ts'
import { openRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'
import { edgeSlug } from './project-edge-runtime.ts'
export const projectEdgeGateway = new Hono()
projectEdgeGateway.all('/project/:ref/functions/v1/:slug{.+}', async (c) => {
  const ref = c.req.param('ref'),
    slug = c.req.param('slug').split('/')[0]
  if (!/^[a-f0-9]{20}$/.test(ref) || !edgeSlug.safeParse(slug).success)
    throw new HTTPException(404, { message: 'Function not found.' })
  const [p] = await sql<
    RuntimeProject[]
  >`select * from openstead.projects where ref=${ref} and status='ACTIVE_HEALTHY'`
  if (!p?.runtime_secrets) throw new HTTPException(503, { message: 'Project is unavailable.' })
  const [f] = await sql<
    { id: string; port: number; verify_jwt: boolean }[]
  >`select f.id,d.port,f.verify_jwt from openstead.edge_functions f join openstead.edge_deployments d on d.id=f.active_deployment where f.project_ref=${ref} and f.slug=${slug} and f.status='ACTIVE'`
  if (!f?.port) throw new HTTPException(404, { message: 'Function not found.' })
  const started = performance.now()
  const pathname = new URL(c.req.url).pathname
  if (f.verify_jwt && c.req.method !== 'OPTIONS') {
    const token = (c.req.header('authorization') ?? c.req.header('apikey') ?? '').replace(
        /^Bearer /,
        ''
      ),
      secret = openRuntimeSecrets(p.runtime_secrets)
    try {
      const { payload } = await jwtVerify(token, Buffer.from(secret.jwtSecret), {
        algorithms: ['HS256'],
      })
      if (
        payload.ref !== ref ||
        !['anon', 'authenticated', 'service_role'].includes(String(payload.role))
      )
        throw Error('Invalid scope')
    } catch {
      try {
        if (!secret.authSigningKey) throw Error('No signing key')
        const { d, p: prime, q, dp, dq, qi, ...key } = secret.authSigningKey
        const { payload } = await jwtVerify(token, await importJWK(key, 'RS256'), {
          algorithms: ['RS256'],
          issuer: `http://localhost:8083/project/${ref}/auth/v1`,
          audience: 'authenticated',
          requiredClaims: ['sub', 'exp'],
        })
        if (payload.role !== 'authenticated') throw Error('Invalid role')
      } catch {
        recordEdgeInvocation(ref, f.id, c.req.method, 401, performance.now() - started, pathname)
        throw new HTTPException(401, { message: 'A valid project access token is required.' })
      }
    }
  }
  const headers = new Headers(c.req.raw.headers)
  for (const key of [...headers.keys()])
    if (
      ['host', 'connection', 'cookie', 'forwarded', 'upgrade', 'transfer-encoding'].includes(key) ||
      key.startsWith('x-forwarded-') ||
      key.startsWith('x-openstead-')
    )
      headers.delete(key)
  const incoming = new URL(c.req.url),
    path = incoming.pathname.slice(`/project/${ref}/functions/v1`.length)
  try {
    const r = await fetch(`http://127.0.0.1:${f.port}${path}${incoming.search}`, {
      method: c.req.method,
      headers,
      body: ['GET', 'HEAD'].includes(c.req.method) ? undefined : c.req.raw.body,
      duplex: 'half',
      redirect: 'manual',
      signal: AbortSignal.timeout(65000),
    } as RequestInit & { duplex: 'half' })
    recordEdgeInvocation(ref, f.id, c.req.method, r.status, performance.now() - started, pathname)
    const output = new Headers(r.headers)
    for (const key of ['connection', 'transfer-encoding', 'set-cookie']) output.delete(key)
    if (output.has('content-encoding')) {
      output.delete('content-encoding')
      output.delete('content-length')
    }
    return new Response(r.body, { status: r.status, headers: output })
  } catch {
    recordEdgeInvocation(ref, f.id, c.req.method, 502, performance.now() - started, pathname)
    throw new HTTPException(502, { message: 'Function could not complete this request.' })
  }
})
