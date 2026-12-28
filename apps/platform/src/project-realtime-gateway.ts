import { runtimeProjectScope } from './runtime-project-scope.ts'
import { reserveMeteredRealtime } from './quota-realtime.ts'
import { projectHostRef } from './production-network.ts'
import { runtimeUpgradeAllowed } from './runtime-websocket.ts'
import { consumeQuota } from './quota-consumption.ts'
import { requireQuota } from './quota-worker.ts'
import { recordRealtimeGateway } from './project-service-logs.ts'
import {
  isLegacyProjectKey,
  registerLegacyRealtime,
  registerProjectRealtimeKey,
} from './project-api-key-token.ts'
import { openRuntimeSecrets } from './project-runtime.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { WebSocket, WebSocketServer } from 'ws'
import { SignJWT } from 'jose'
import { tokenHash } from './security.ts'
import type { Server } from 'node:http'
import { sql } from './database.ts'
import type { RuntimeProject } from './project-runtime.ts'
export const projectRealtimeGateway = new Hono()
async function target(ref: string) {
  if (!/^[a-f0-9]{20}$/.test(ref)) return undefined
  const [p] = await sql<
    RuntimeProject[]
  >`select * from openstead.projects where ref=${ref} and ${runtimeProjectScope('ref')} and status='ACTIVE_HEALTHY'`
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
  const websocketServer = new WebSocketServer({ noServer: true, maxPayload: 1048576 })
  server.on('close', () => websocketServer.close())
  server.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    const host = req.headers.host?.toLowerCase().replace(/:\d+$/, '') ?? ''
    const brandedRef = projectHostRef(host)
    if (!brandedRef && !runtimeUpgradeAllowed(req.headers)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    let upstream: WebSocket | undefined, client: WebSocket | undefined
    let projectRef: string | undefined
    const subscriptions = new Map<string, () => void>()
    let legacy = false
    let lease: Awaited<ReturnType<typeof reserveMeteredRealtime>> | undefined
    socket.once('close', () => { void lease?.release().catch(() => {}) })
    const close = () => {
      if (client?.readyState === WebSocket.OPEN) client.close(1008, 'Project access changed')
      else socket.destroy()
      upstream?.close()
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost'),
        ref = brandedRef
          ? (url.pathname === '/realtime/v1/websocket' ? brandedRef : undefined)
          : /^\/project\/([a-f0-9]{20})\/realtime\/v1\/websocket$/.exec(url.pathname)?.[1]
      const p = ref && (await target(ref))
      if (!p) {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
        return
      }
      await requireQuota(p.ref, 'EGRESS')
      projectRef = p.ref
      const normalize = async (value: string) =>
        sql.begin(async (tx) => {
          const [row] =
            await tx`select runtime_secrets from openstead.projects where ref=${p.ref} and status='ACTIVE_HEALTHY' for share`
          if (!row?.runtime_secrets) throw Error('Project unavailable')
          const secret = openRuntimeSecrets(row.runtime_secrets)
          if (value.startsWith('os_publishable_') || value.startsWith('os_secret_')) {
            const key = secret.apiKeys.find((k) => tokenHash(k.value) === tokenHash(value))
            if (
              !key ||
              (key.type === 'secret' && (req.headers.origin || req.headers['sec-fetch-site']))
            )
              throw Error('Invalid API key')
            if (!subscriptions.has(key.id))
              subscriptions.set(key.id, registerProjectRealtimeKey(p.ref, key.id, close))
            return new SignJWT({
              role: key.type === 'secret' ? 'service_role' : 'anon',
              ref: p.ref,
              iss: 'openstead-project',
            })
              .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
              .setIssuedAt()
              .setExpirationTime('15m')
              .sign(Buffer.from(secret.jwtSecret))
          }
          if (await isLegacyProjectKey(p.ref, secret.jwtSecret, [value])) {
            if (!secret.legacyApiKeysEnabled) throw Error('Legacy API key disabled')
            legacy = true
            if (!subscriptions.has('legacy'))
              subscriptions.set('legacy', registerLegacyRealtime(p.ref, close))
          }
          return value
        })
      for (const name of ['apikey', 'access_token']) {
        if (url.searchParams.getAll(name).length > 1) throw Error('Duplicate credential')
        const value = url.searchParams.get(name)
        if (value) url.searchParams.set(name, await normalize(value))
      }
      if (!url.searchParams.get('apikey') && typeof req.headers.apikey === 'string')
        url.searchParams.set('apikey', await normalize(req.headers.apikey))
      if (socket.destroyed) return
      const protocol = req.headers['sec-websocket-protocol']?.split(',').map((p) => p.trim())
      upstream = new WebSocket(
        `ws://127.0.0.1:${p.realtime_port}/socket/websocket${url.search}`,
        protocol ?? [],
        { headers: { host: `${p.ref}.localhost` }, handshakeTimeout: 10000, maxPayload: 1048576 }
      )
      upstream.on('unexpected-response', (_request, response) => {
        socket.end(`HTTP/1.1 ${response.statusCode ?? 502} Rejected\r\nConnection: close\r\n\r\n`)
        response.resume()
      })
      upstream.on('error', () => {
        client?.terminate()
        socket.destroy()
      })
      socket.on('close', () => {
        upstream?.terminate()
        for (const unsubscribe of subscriptions.values()) unsubscribe()
        subscriptions.clear()
      })
      upstream.on('open', async () => {
        try { lease = await reserveMeteredRealtime(p.ref) } catch { socket.end('HTTP/1.1 402 Payment Required\r\nConnection: close\r\n\r\n'); upstream?.close(); return }
        if (socket.destroyed) { await lease.release(); return }
        websocketServer.handleUpgrade(req, socket, head, (accepted) => {
          client = accepted
          recordRealtimeGateway(p.ref, 101, 'Realtime connection accepted')
          let queue = Promise.resolve(),
            pendingBytes = 0
          const maxLifetime = setTimeout(
            () => accepted.close(1012, 'Refresh project authorization'),
            14 * 60 * 1000
          )
          maxLifetime.unref()
          let checking = false
          const revocations = setInterval(async () => {
            if (checking) return
            checking = true
            try {
              if (!await lease?.renew()) { close(); return }
              await requireQuota(p.ref, 'EGRESS')
              const [row] =
                await sql`select runtime_secrets from openstead.projects where ref=${p.ref} and status='ACTIVE_HEALTHY'`
              if (!row?.runtime_secrets) {
                close()
                return
              }
              const secret = openRuntimeSecrets(row.runtime_secrets)
              if (
                (legacy && !secret.legacyApiKeysEnabled) ||
                [...subscriptions.keys()].some(
                  (id) => id !== 'legacy' && !secret.apiKeys.some((k) => k.id === id)
                )
              )
                close()
            } catch {
              close()
            } finally {
              checking = false
            }
          }, 5000)
          revocations.unref()
          accepted.on('message', (data, binary) => {
            const frame = Array.isArray(data)
              ? Buffer.concat(data)
              : Buffer.isBuffer(data)
                ? data
                : Buffer.from(data)
            pendingBytes += frame.length
            if (pendingBytes > 4194304) {
              accepted.close(1009, 'Message backlog exceeded')
              return
            }
            queue = queue.then(async () => {
              try {
                if (binary) {
                  accepted.close(1003, 'Use JSON for Realtime protocol messages')
                  return
                }
                const message: unknown = JSON.parse(frame.toString())
                const payload = Array.isArray(message)
                  ? message[4]
                  : message && typeof message === 'object'
                    ? 'payload' in message
                      ? message.payload
                      : undefined
                    : undefined
                if (
                  payload &&
                  typeof payload === 'object' &&
                  'access_token' in payload &&
                  typeof payload.access_token === 'string'
                )
                  payload.access_token = await normalize(payload.access_token)
                if (upstream?.readyState === WebSocket.OPEN && upstream.bufferedAmount < 4194304)
                  upstream.send(JSON.stringify(message))
                else accepted.close(1011, 'Realtime upstream unavailable')
              } catch {
                accepted.close(1008, 'Invalid project authorization')
              } finally {
                pendingBytes -= frame.length
              }
            })
          })
          let outgoing = Promise.resolve(),
            outgoingBytes = 0
          upstream!.on('message', (data, binary) => {
            const size = Array.isArray(data)
              ? data.reduce((n, b) => n + b.length, 0)
              : data instanceof ArrayBuffer
                ? data.byteLength
                : data.length
            outgoingBytes += size
            if (outgoingBytes + accepted.bufferedAmount > 4194304) {
              accepted.close(1009, 'Message backlog exceeded')
              return
            }
            outgoing = outgoing.then(async () => {
              try {
                if (accepted.readyState !== WebSocket.OPEN) return
                const raw = Array.isArray(data)
                  ? Buffer.concat(data)
                  : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data)
                const message = JSON.parse(raw.toString())
                const event = Array.isArray(message) ? message[3] : message.event
                if (
                  ['broadcast', 'postgres_changes', 'presence_diff', 'presence_state'].includes(
                    event
                  )
                )
                  await consumeQuota(p.ref, 'REALTIME_MESSAGES', 1)
                await consumeQuota(p.ref, 'EGRESS', size)
                if (accepted.readyState === WebSocket.OPEN) accepted.send(data, { binary })
              } catch {
                accepted.close(1008, 'Transfer quota reached or unavailable')
              } finally {
                outgoingBytes -= size
              }
            })
          })
          upstream!.on('close', () => accepted.close(1012, 'Realtime connection closed'))
          accepted.on('close', () => {
            clearTimeout(maxLifetime)
            clearInterval(revocations)
            upstream?.close()
            for (const unsubscribe of subscriptions.values()) unsubscribe()
            subscriptions.clear()
          })
          accepted.on('error', () => {
            upstream?.terminate()
            accepted.terminate()
          })
        })
      })
    } catch {
      if (projectRef) recordRealtimeGateway(projectRef, 401, 'Realtime authorization rejected')
      for (const unsubscribe of subscriptions.values()) unsubscribe()
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
    }
  })
}
