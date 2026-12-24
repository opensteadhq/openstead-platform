import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
const f = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(f.ref, 'ed8e9bc6f07a67cc376c')
const auth = await fetch('http://127.0.0.1:9999/token?grant_type=password', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: f.email, password: f.password }),
})
assert.ok(auth.ok)
const session = await auth.json(),
  root = 'http://localhost:8083',
  base = `/v1/projects/${f.ref}/api-keys`,
  ids: string[] = [],
  sockets: WebSocket[] = []
const call = (path: string, method = 'GET', body?: unknown) =>
  fetch(root + path, {
    method,
    headers: {
      authorization: 'Bearer ' + session.access_token,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  })
async function connect(key: string, origin?: string) {
  const socket = new WebSocket(
    `ws://localhost:8083/project/${f.ref}/realtime/v1/websocket?apikey=${encodeURIComponent(key)}&vsn=1.0.0`,
    origin ? { headers: { Origin: origin } } : {}
  )
  sockets.push(socket)
  return new Promise<WebSocket>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.terminate()
      reject(Error('Realtime connection timed out'))
    }, 10000)
    socket.once('open', () => {
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once('error', () => {
      clearTimeout(timer)
      reject(Error('Realtime rejected authorization'))
    })
  })
}
async function join(socket: WebSocket, key: string, topic: string) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Realtime join timed out')), 10000)
    socket.once('message', (data) => {
      clearTimeout(timer)
      const m = JSON.parse(data.toString())
      m.payload?.status === 'ok' ? resolve() : reject(Error('Realtime channel rejected'))
    })
    socket.send(
      JSON.stringify({
        topic,
        event: 'phx_join',
        payload: {
          config: {
            broadcast: { ack: true, self: true },
            presence: { enabled: false },
            postgres_changes: [],
            private: false,
          },
          access_token: key,
        },
        ref: 'join',
      })
    )
  })
}
try {
  const created = await call(base, 'POST', {
    type: 'publishable',
    name: 'F064 disposable realtime key',
  })
  assert.equal(created.status, 201)
  const key = await created.json()
  ids.push(key.id)
  const a = await connect(key.api_key),
    b = await connect(key.api_key),
    topic = 'realtime:f064-' + randomUUID()
  await join(a, key.api_key, topic)
  await join(b, key.api_key, topic)
  const received = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Broadcast delivery timed out')), 10000)
    b.on('message', (data) => {
      const m = JSON.parse(data.toString())
      if (m.event === 'broadcast' && m.payload?.event === 'opaque-test') {
        clearTimeout(timer)
        resolve()
      }
    })
  })
  a.send(
    JSON.stringify({
      topic,
      event: 'broadcast',
      payload: { type: 'broadcast', event: 'opaque-test', payload: { ok: true } },
      ref: 'broadcast',
    })
  )
  await received
  const closed = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Revoked socket remained open')), 10000)
    b.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
  })
  assert.equal((await call(base + '/' + key.id, 'DELETE')).status, 204)
  ids.splice(ids.indexOf(key.id), 1)
  await closed
  await assert.rejects(connect(key.api_key))
  const secret = await call(base, 'POST', {
    type: 'secret',
    name: 'F064 disposable server realtime key',
  })
  assert.equal(secret.status, 201)
  const sk = await secret.json()
  ids.push(sk.id)
  const reveal = await call(base + '/' + sk.id + '?reveal=true')
  const value = (await reveal.json()).api_key
  await assert.rejects(connect(value, 'https://example.test'))
  const server = await connect(value)
  await join(server, value, 'realtime:f064-server-' + randomUUID())
  console.log(
    'Opaque Realtime passed: SDK-shaped joins, two-client broadcast, live revocation, reconnect denial, browser-secret denial and server-secret access.'
  )
} finally {
  for (const s of sockets) s.terminate()
  for (const id of ids) await call(base + '/' + id, 'DELETE')
}
