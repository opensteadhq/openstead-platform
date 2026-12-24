import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { SignJWT, importJWK, decodeProtectedHeader } from 'jose'
import { sql } from '../src/database.ts'
import {
  openRuntimeSecrets,
  sealRuntimeSecrets,
  type RuntimeProject,
} from '../src/project-runtime.ts'
import { ensureProjectAuth } from '../src/project-auth-runtime.ts'
import { ensureProjectStorage } from '../src/project-storage-runtime.ts'
import { refreshRealtimeSigningKeys } from '../src/project-realtime-runtime.ts'
import { runtimeApiKey } from '../src/project-gateway.ts'
const f = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(f.ref, 'ed8e9bc6f07a67cc376c')
const [p] = await sql<RuntimeProject[]>`select * from openstead.projects where ref=${f.ref}`
const initial = openRuntimeSecrets(p.runtime_secrets!)
const login = await fetch('http://127.0.0.1:9999/token?grant_type=password', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: f.email, password: f.password }),
})
assert.ok(login.ok)
const session = await login.json(),
  root = 'http://localhost:8083',
  base = `/v1/projects/${f.ref}/config/auth/signing-keys`
const call = (path: string, method = 'GET', body?: unknown) =>
  fetch(root + path, {
    method,
    headers: {
      authorization: 'Bearer ' + session.access_token,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(180000),
  })
const api = await runtimeApiKey(p.ref, 'anon', initial.jwtSecret)
const request = async (token: string, path = '/rest/v1/') =>
  fetch(`${root}/project/${p.ref}${path}`, {
    headers: { apikey: api, authorization: 'Bearer ' + token },
  })
async function realtimeAccepts(token: string) {
  const socket = new WebSocket(
    `ws://localhost:8083/project/${p.ref}/realtime/v1/websocket?apikey=${encodeURIComponent(api)}&vsn=1.0.0`
  )
  return new Promise<boolean>((resolve, reject) => {
    const finish = (accepted: boolean) => {
      clearTimeout(timer)
      socket.close()
      resolve(accepted)
    }
    const timer = setTimeout(() => {
      socket.close()
      reject(Error('Realtime authorization timed out'))
    }, 10000)
    socket.addEventListener(
      'open',
      () =>
        socket.send(
          JSON.stringify({
            topic: 'realtime:f064-' + randomUUID(),
            event: 'phx_join',
            payload: {
              config: {
                broadcast: { ack: false, self: false },
                presence: { enabled: false },
                postgres_changes: [],
                private: false,
              },
              access_token: token,
            },
            ref: '1',
          })
        ),
      { once: true }
    )
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data))
      if (message.event === 'phx_reply' && message.ref === '1')
        finish(message.payload.status === 'ok')
    })
    socket.addEventListener('error', () => finish(false), { once: true })
  })
}
let changed = false,
  userId: string | undefined
const serviceKey = await runtimeApiKey(p.ref, 'service_role', initial.jwtSecret)
const authCall = (path: string, method = 'GET', body?: unknown) =>
  fetch(`${root}/project/${p.ref}/auth/v1${path}`, {
    method,
    headers: {
      apikey: serviceKey,
      authorization: 'Bearer ' + serviceKey,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  })
try {
  const denied = await fetch(root + base)
  assert.equal(denied.status, 401)
  const old = await call(base)
  assert.equal(old.status, 200)
  const create = await call(base, 'POST', { algorithm: 'ES256', status: 'in_use' })
  assert.equal(create.status, 201, await create.clone().text())
  changed = true
  const first = await create.json()
  assert.ok(!JSON.stringify(first).includes('private_jwk'))
  assert.ok(!('d' in first.public_jwk))
  const [saved] = await sql`select runtime_secrets from openstead.projects where ref=${p.ref}`
  const key = openRuntimeSecrets(saved.runtime_secrets).signingKeys.find((k) => k.id === first.id)!
  const token = await new SignJWT({
    sub: randomUUID(),
    role: 'authenticated',
    aud: 'authenticated',
  })
    .setProtectedHeader({ alg: 'ES256', kid: first.id })
    .setIssuer(`${root}/project/${p.ref}/auth/v1`)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(await importJWK(key.private_jwk, 'ES256'))
  assert.equal((await request(token)).status, 200, 'Data API accepts current asymmetric token')
  const storage = await request(token, '/storage/v1/bucket')
  assert.equal(storage.status, 200, await storage.clone().text())
  const jwks = await fetch(`${root}/project/${p.ref}/auth/v1/.well-known/jwks.json`)
  assert.ok(jwks.ok)
  assert.ok((await jwks.json()).keys.some((k: { kid: string }) => k.kid === first.id))
  const email = 'f064-' + randomUUID() + '@example.test',
    password = 'F064!' + randomUUID()
  const user = await authCall('/admin/users', 'POST', { email, password, email_confirm: true })
  assert.equal(user.status, 200, await user.clone().text())
  userId = (await user.json()).id
  const login = await authCall('/token?grant_type=password', 'POST', { email, password })
  assert.equal(login.status, 200, await login.clone().text())
  const issued = (await login.json()).access_token
  assert.deepEqual(
    decodeProtectedHeader(issued).kid,
    first.id,
    'Auth issues tokens with the current signing key'
  )
  assert.equal((await request(issued)).status, 200, 'real application sign-in token reaches REST')
  assert.equal(await realtimeAccepts(issued), true, 'Realtime accepts the current Auth token')
  console.log('Current signing key reaches Auth issuance, REST, Storage, Realtime and public JWKS.')
  const next = await call(base, 'POST', { algorithm: 'RS256', status: 'standby' })
  assert.equal(next.status, 201, await next.clone().text())
  const second = await next.json()
  const promote = await call(base + '/' + second.id, 'PATCH', { status: 'in_use' })
  assert.equal(promote.status, 200, await promote.clone().text())
  assert.equal((await request(token)).status, 200, 'rotation retains previous tokens')
  assert.equal(
    await realtimeAccepts(issued),
    true,
    'Realtime retains previous tokens during rotation'
  )
  const invalid = await call(base + '/' + second.id, 'PATCH', { status: 'revoked' })
  assert.equal(invalid.status, 409, 'current key cannot be revoked')
  const revoke = await call(base + '/' + first.id, 'PATCH', { status: 'revoked' })
  assert.equal(revoke.status, 200, await revoke.clone().text())
  assert.equal((await request(token)).status, 401, 'revocation reaches the gateway')
  assert.equal(await realtimeAccepts(issued), false, 'Realtime rejects revoked signing keys')
  const rejectedStorage = await request(token, '/storage/v1/bucket')
  assert.equal(rejectedStorage.status, 400)
  assert.ok(
    ['InvalidJWT', 'Unauthorized'].includes((await rejectedStorage.json()).error),
    'Storage explicitly rejects the revoked signing key'
  )
  const removed = await call(base + '/' + first.id, 'DELETE')
  assert.equal(removed.status, 204)
  console.log(
    'F064 signing keys passed: current/standby/rotation, public JWKS, REST and Storage propagation, previous-token grace, revocation, deletion and authentication.'
  )
} finally {
  if (userId) {
    const deleted = await authCall('/admin/users/' + userId, 'DELETE')
    assert.ok(deleted.ok)
  }
  if (changed) {
    const [fresh] = await sql<RuntimeProject[]>`select * from openstead.projects where ref=${p.ref}`
    const s = {
      ...openRuntimeSecrets(fresh.runtime_secrets!),
      signingKeys: initial.signingKeys,
      authSigningKey: initial.authSigningKey,
    }
    fresh.runtime_secrets = sealRuntimeSecrets(s)
    await sql`update openstead.projects set runtime_secrets=${fresh.runtime_secrets} where ref=${p.ref}`
    await ensureProjectAuth(fresh)
    if (fresh.storage_port) await ensureProjectStorage(fresh)
    if (fresh.realtime_port) await refreshRealtimeSigningKeys(fresh)
    console.log('Restored the disposable project original signing configuration.')
  }
  await sql.end()
}
