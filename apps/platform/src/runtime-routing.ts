import { timingSafeEqual } from 'node:crypto'
import type { MiddlewareHandler } from 'hono'
import { productionNetwork, isRuntimePath, projectHostRef } from './production-network.ts'

const transportHeader = 'x-openstead-runtime-token'
const hopHeaders = [
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]

export function runtimeTokenMatches(received: string | undefined, expected: string | undefined) {
  if (!received || !expected) return false
  const left = Buffer.from(received),
    right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

export function runtimeRouting(
  settings = productionNetwork,
  transport: typeof fetch = fetch
): MiddlewareHandler {
  return async (c, next) => {
    if (settings.OPENSTEAD_SERVICE_ROLE === 'runtime' && c.req.path !== '/health') {
      const ref = projectHostRef(new URL(c.req.url).hostname, settings)
      const onProjectHost = ref !== undefined && c.req.path.startsWith(`/project/${ref}/`)
      if (!onProjectHost && !runtimeTokenMatches(c.req.header(transportHeader), settings.OPENSTEAD_RUNTIME_TOKEN))
        return c.json({ message: 'Runtime authentication required.' }, 401)
      const addressedProject = c.req.path.match(
        /^\/(?:project|v[12]\/projects|platform\/(?:projects|pg-meta|auth|storage|realtime|database))\/([a-f0-9]{20})(?:\/|$)/
      )?.[1]
      if (
        addressedProject &&
        settings.OPENSTEAD_RUNTIME_EXCLUDED_PROJECTS.split(',').includes(addressedProject)
      )
        return c.json({ message: 'Project runtime is unavailable.' }, 503)
      if (!isRuntimePath(c.req.path)) return c.json({ message: 'Runtime route not found.' }, 404)
    }
    if (settings.OPENSTEAD_SERVICE_ROLE !== 'control' || !isRuntimePath(c.req.path)) return next()
    if (c.req.header('upgrade'))
      return c.json({ message: 'Use the Realtime WebSocket endpoint.' }, 400)
    const url = new URL(c.req.url),
      target = new URL(settings.OPENSTEAD_RUNTIME_ORIGIN!)
    target.pathname = url.pathname
    target.search = url.search
    const headers = new Headers(c.req.raw.headers)
    for (const name of hopHeaders) headers.delete(name)
    headers.set(transportHeader, settings.OPENSTEAD_RUNTIME_TOKEN!)
    headers.set('x-forwarded-proto', 'https')
    try {
      const response = await transport(target, {
        method: c.req.method,
        headers,
        body: ['GET', 'HEAD'].includes(c.req.method) ? undefined : await c.req.arrayBuffer(),
        redirect: 'manual',
        signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(120_000)]),
      })
      const responseHeaders = new Headers(response.headers)
      for (const name of [...hopHeaders, transportHeader, 'content-encoding', 'content-length'])
        responseHeaders.delete(name)
      return new Response(response.body, { status: response.status, headers: responseHeaders })
    } catch {
      return c.json({ message: 'Project runtime is unavailable. Try again shortly.' }, 503)
    }
  }
}
