import { cachedPublicObject } from './storage-cache.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { sql } from './database.ts'
import type { RuntimeProject } from './project-runtime.ts'
import { projectPublicRequest } from './production-network.ts'

export const projectStorageGateway = new Hono()
projectStorageGateway.all('/project/:ref/storage/v1/*', async (c) => {
  const ref = c.req.param('ref')
  if (!/^[a-f0-9]{20}$/.test(ref)) throw new HTTPException(404, { message: 'Project not found.' })
  const [p] = await sql<
    RuntimeProject[]
  >`select * from openstead.projects where ref=${ref} and status<>'REMOVED'`
  if (!p) throw new HTTPException(404, { message: 'Project not found.' })
  if (p.status !== 'ACTIVE_HEALTHY' || !p.storage_port)
    throw new HTTPException(503, { message: 'Project Storage is unavailable.' })
  const incoming = new URL(c.req.url),
    { origin, pathPrefix } = projectPublicRequest(ref, c.req.url),
    publicOrigin = new URL(origin),
    prefix = `${pathPrefix}/storage/v1`,
    path = incoming.pathname.slice(`/project/${ref}/storage/v1`.length) || '/'
  const headers = new Headers()
  for (const [name, value] of c.req.raw.headers) {
    if (
      [
        'host',
        'connection',
        'cookie',
        'forwarded',
        'transfer-encoding',
        'upgrade',
        'expect',
        'x-openstead-runtime-token',
      ].includes(name) ||
      name.startsWith('x-forwarded-')
    )
      continue
    headers.set(name, value)
  }
  if (!headers.has('authorization') && headers.has('apikey'))
    headers.set('authorization', `Bearer ${headers.get('apikey')}`)
  // Native Storage verifies JWTs, signed URLs, TUS tokens and SigV4 before accessing objects.
  headers.set('x-forwarded-host', ref)
  headers.set('x-openstead-signing-host', publicOrigin.host)
  headers.set('x-forwarded-proto', publicOrigin.protocol.slice(0, -1))
  headers.set('x-forwarded-prefix', prefix)
  headers.set('x-forwarded-path', prefix + (path === '/' && !incoming.pathname.endsWith('/') ? '' : path))
  headers.set('host', publicOrigin.host)
  let response: Response
  try {
    response = await cachedPublicObject(c.req.raw, ref + path, headers, () => fetch(`http://127.0.0.1:${p.storage_port}${path}${incoming.search}`, {
      method: c.req.method,
      headers,
      body: ['GET', 'HEAD'].includes(c.req.method) ? undefined : c.req.raw.body,
      duplex: 'half',
      redirect: 'manual',
      signal: AbortSignal.timeout(120000),
    } as RequestInit & { duplex: 'half' }))
  } catch {
    throw new HTTPException(502, { message: 'Project Storage could not complete this request.' })
  }
  const output = new Headers(response.headers)
  for (const key of ['connection', 'transfer-encoding', 'keep-alive', 'set-cookie'])
    output.delete(key)
  const location = output.get('location')
  if (location) {
    const parsed = new URL(location, `http://127.0.0.1:${p.storage_port}`)
    if (parsed.hostname === '127.0.0.1' || parsed.host === ref)
      output.set(
        'location',
        publicOrigin.origin +
          (parsed.pathname.startsWith(prefix + '/') ? '' : prefix) +
          parsed.pathname +
          parsed.search
      )
  }
  if (response.body && /^(?:gzip|deflate|br)$/.test(output.get('content-encoding') ?? '')) {
    output.delete('content-encoding')
    output.delete('content-length')
  }
  output.set('x-content-type-options', 'nosniff')
  let bytes = 0,
    recorded = false
  const record = async () => {
    if (recorded) return
    recorded = true
    try {
      await sql`insert into openstead.project_storage_metrics(project_ref,bucket,requests,egress_bytes,errors,transformations) values(${ref},date_trunc('minute',now()),1,${bytes},${response.status >= 400 ? 1 : 0},${path.startsWith('/render/image/') && response.ok ? 1 : 0}) on conflict(project_ref,bucket) do update set requests=project_storage_metrics.requests+1,egress_bytes=project_storage_metrics.egress_bytes+excluded.egress_bytes,errors=project_storage_metrics.errors+excluded.errors,transformations=project_storage_metrics.transformations+excluded.transformations`
    } catch {
      console.error('Storage usage recording failed.')
    }
  }
  const reader = response.body?.getReader()
  const body = reader
    ? new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const value = await reader.read()
            if (value.done) {
              await record()
              controller.close()
            } else {
              bytes += value.value.byteLength
              controller.enqueue(value.value)
            }
          } catch (error) {
            await record()
            controller.error(error)
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason)
          } finally {
            await record()
          }
        },
      })
    : null
  if (!reader) await record()

  return new Response(body, { status: response.status, headers: output })
})
