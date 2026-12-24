import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { sql } from '../src/database.ts'
import { openRuntimeSecrets } from '../src/project-runtime.ts'
import { runtimeApiKey } from '../src/project-api-key-token.ts'
const f = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(f.ref, 'ed8e9bc6f07a67cc376c')
const [p] = await sql`select runtime_secrets from openstead.projects where ref=${f.ref}`
const secret = openRuntimeSecrets(p.runtime_secrets)
const auth = await fetch('http://127.0.0.1:9999/token?grant_type=password', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: f.email, password: f.password }),
})
assert.ok(auth.ok)
const session = await auth.json(),
  root = 'http://localhost:8083',
  base = `/v1/projects/${f.ref}/api-keys`
const call = (path: string, method = 'GET', body?: unknown) =>
  fetch(root + path, {
    method,
    headers: {
      authorization: 'Bearer ' + session.access_token,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  })
const old = await call(base + '/legacy'),
  prior = (await old.json()).enabled
let id: string | undefined, socket: WebSocket | undefined
try {
  const enable = await call(base + '/legacy?enabled=true', 'PUT')
  assert.equal(enable.status, 200)
  const key = await call(base, 'POST', {
    name: 'F064 disposable legacy switch',
    type: 'publishable',
  })
  assert.equal(key.status, 201)
  const created = await key.json()
  id = created.id
  const legacy = await runtimeApiKey(f.ref, 'anon', secret.jwtSecret)
  const invoke = (apikey: string) =>
    fetch(`${root}/project/${f.ref}/rest/v1/`, { headers: { apikey } })
  assert.equal((await invoke(legacy)).status, 200)
  socket = new WebSocket(
    `ws://localhost:8083/project/${f.ref}/realtime/v1/websocket?apikey=${encodeURIComponent(legacy)}&vsn=1.0.0`
  )
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Realtime handshake timed out')), 10000)
    socket!.addEventListener(
      'open',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true }
    )
    socket!.addEventListener(
      'error',
      () => {
        clearTimeout(timer)
        reject(Error('Realtime handshake failed'))
      },
      { once: true }
    )
  })
  const closed = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Legacy socket was not disconnected')), 10000)
    socket!.addEventListener(
      'close',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true }
    )
  })
  const disabled = await call(base + '/legacy?enabled=false', 'PUT')
  assert.equal(disabled.status, 200, await disabled.clone().text())
  await closed
  assert.equal((await invoke(legacy)).status, 401)
  assert.equal((await invoke(created.api_key)).status, 200, 'opaque keys remain usable')
  const service = await runtimeApiKey(f.ref, 'service_role', secret.jwtSecret)
  assert.equal((await invoke(service)).status, 401)
  const enabled = await call(base + '/legacy?enabled=true', 'PUT')
  assert.equal(enabled.status, 200)
  assert.equal((await invoke(legacy)).status, 200)
  console.log(
    'F064 legacy toggle passed: native REST denial/re-enable, opaque key continuity and active Realtime disconnection.'
  )
} finally {
  socket?.close()
  const restore = await call(base + '/legacy?enabled=' + String(prior), 'PUT')
  assert.equal(restore.status, 200)
  if (id) assert.equal((await call(base + '/' + id, 'DELETE')).status, 204)
  await sql.end()
}
