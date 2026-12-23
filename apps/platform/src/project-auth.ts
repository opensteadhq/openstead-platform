import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { openRuntimeSecrets } from './project-runtime.ts'

export const projectAuth = new Hono<Env>()

projectAuth.all('/platform/projects/:ref/auth/*', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (!p.runtime_secrets || !p.auth_port)
    throw new HTTPException(503, { message: 'Project Auth is not available.' })
  const secrets = openRuntimeSecrets(p.runtime_secrets)
  const subPath = c.req.path.replace(/^\/platform\/projects\/[^/]+\/auth/, '') || '/'
  const qs = c.req.url.includes('?') ? '?' + c.req.url.split('?')[1] : ''
  const url = `http://127.0.0.1:${p.auth_port}${subPath}${qs}`
  const body =
    c.req.method !== 'GET' && c.req.method !== 'HEAD' ? await c.req.text() : undefined
  const res = await fetch(url, {
    method: c.req.method,
    headers: {
      'Content-Type': c.req.header('content-type') ?? 'application/json',
      apikey: secrets.jwtSecret,
      Authorization: `Bearer ${secrets.jwtSecret}`,
    },
    body,
  })
  const text = await res.text()
  return new Response(text, {
    status: res.status,
    headers: { 'Content-Type': res.headers.get('content-type') ?? 'application/json' },
  })
})
