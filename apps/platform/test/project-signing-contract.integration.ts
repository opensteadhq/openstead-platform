import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { sql } from '../src/database.ts'
const f = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(f.ref, 'ed8e9bc6f07a67cc376c')
const auth = await fetch('http://127.0.0.1:9999/token?grant_type=password', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: f.email, password: f.password }),
})
assert.ok(auth.ok)
const session = await auth.json(),
  path = `http://localhost:8083/v1/projects/${f.ref}/config/auth/signing-keys`
const call = (body: unknown) =>
  fetch(path, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + session.access_token,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })
try {
  assert.equal(
    (await call({ algorithm: 'ES256', private_jwk: { kty: 'EC', d: 'invalid' } })).status,
    400
  )
  const lock = await sql.reserve(),
    name = 'project-auth:' + f.ref
  await lock`select pg_advisory_lock(hashtext(${name}))`
  try {
    assert.equal(
      (await call({ algorithm: 'ES256', status: 'standby' })).status,
      409,
      'concurrent configuration changes fail promptly rather than exhausting the pool'
    )
  } finally {
    await lock`select pg_advisory_unlock(hashtext(${name}))`
    lock.release()
  }
  console.log(
    'F064 signing contracts passed: invalid import rejection and concurrent update protection.'
  )
} finally {
  await sql.end()
}
