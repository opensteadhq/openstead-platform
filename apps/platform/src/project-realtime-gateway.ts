import { isLegacyProjectKey, registerLegacyRealtime } from './project-api-key-token.ts'
import { openRuntimeSecrets } from './project-runtime.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { request } from 'node:http'
import type { Server } from 'node:http'
import { sql } from './database.ts'
import type { RuntimeProject } from './project-runtime.ts'
export const projectRealtimeGateway = new Hono()
async function target(ref: string) {
  if (!/^[a-f0-9]{20}$/.test(ref)) return undefined
  const [p] = await sql<
    RuntimeProject[]
  >`select * from openstead.projects where ref=${ref} and status='ACTIVE_HEALTHY'`
  return p?.realtime_port ? p : undefined
}
projectRealtimeGateway.post('/project/:ref/realtime/v1/api/broadcast', async (c) => {
  const p = await target(c.req.param('ref'))
  if (!p) throw new HTTPException(503, { message: 'Project Realtime is unavailable.' })
  const r = await fetch(`http://127.0.0.1:${p.realtime_port}/api/broadcast`, {
    method: 'POST',
    headers: {
      host: `${p.ref}.localhost`,
      authorization: c.req.header('authorization') ?? `Bearer ${c.req.header('apikey') ?? ''}`,
      'content-type': 'application/json',
    },
    body: await c.req.text(),
    signal: AbortSignal.timeout(10000),
    redirect: 'manual',
  })
  return new Response(r.body, {
    status: r.status,
    headers: { 'content-type': r.headers.get('content-type') ?? 'application/json' },
  })
})
export function attachRealtimeUpgrades(server: Server) {
  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    try {
      const url = new URL(req.url ?? '/', 'http://localhost'),
        match = url.pathname.match(/^\/project\/([a-f0-9]{20})\/realtime\/v1\/websocket$/)
      const p = match && (await target(match[1]))
      if (!p) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
        return
      }
      const allowed = await sql.begin(async (tx) => {
        const [row] =
          await tx`select runtime_secrets from openstead.projects where ref=${p.ref} for share`
        if (!row?.runtime_secrets) return false
        const secret = openRuntimeSecrets(row.runtime_secrets)
        const legacy = await isLegacyProjectKey(p.ref, secret.jwtSecret, [
          url.searchParams.get('apikey') ?? undefined,
          url.searchParams.get('access_token') ?? undefined,
          req.headers.authorization?.replace(/^Bearer /i, ''),
        ])
        if (legacy && !secret.legacyApiKeysEnabled) return false
        if (legacy) {
          const unregister = registerLegacyRealtime(p.ref, () => socket.destroy())
          socket.on('close', unregister)
        }
        return true
      })
      if (!allowed) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        return
      }
      const upstream = request({
        host: '127.0.0.1',
        port: p.realtime_port!,
        path: '/socket/websocket' + url.search,
        method: 'GET',
        headers: {
          host: `${p.ref}.localhost`,
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-key': req.headers['sec-websocket-key'] ?? '',
          'sec-websocket-version': '13',
          ...(req.headers['sec-websocket-protocol']
            ? { 'sec-websocket-protocol': req.headers['sec-websocket-protocol'] }
            : {}),
        },
      })
      const timer = setTimeout(() => upstream.destroy(), 10000)
      upstream.on('upgrade', (response, remote, extra) => {
        clearTimeout(timer)
        socket.write(
          `HTTP/1.1 ${response.statusCode} Switching Protocols\r\n` +
            Object.entries(response.headers)
              .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
              .join('\r\n') +
            '\r\n\r\n'
        )
        if (extra.length) socket.write(extra)
        if (head.length) remote.write(head)
        remote.on('error', () => socket.destroy())
        socket.on('close', () => remote.destroy())
        remote.on('close', () => socket.destroy())
        socket.pipe(remote)
        remote.pipe(socket)
      })
      upstream.on('response', (response) => {
        clearTimeout(timer)
        socket.end(`HTTP/1.1 ${response.statusCode ?? 502} Rejected\r\nConnection: close\r\n\r\n`)
        response.resume()
      })
      upstream.on('error', () => {
        clearTimeout(timer)
        socket.destroy()
      })
      socket.on('close', () => upstream.destroy())
      upstream.end()
    } catch {
      socket.destroy()
    }
  })
}
