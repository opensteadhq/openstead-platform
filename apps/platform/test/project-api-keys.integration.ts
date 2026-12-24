import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
const fixture = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(fixture.ref, 'ed8e9bc6f07a67cc376c')
const root = 'http://localhost:8083',
  base = `/v1/projects/${fixture.ref}/api-keys`
const response = await fetch('http://127.0.0.1:9999/token?grant_type=password', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: fixture.email, password: fixture.password }),
})
assert.ok(response.ok)
const session = await response.json(),
  ids: string[] = []
const call = (path: string, method = 'GET', body?: unknown) =>
  fetch(root + path, {
    method,
    headers: {
      authorization: 'Bearer ' + session.access_token,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
try {
  for (const type of ['publishable', 'secret']) {
    const created = await call(base, 'POST', { type, name: 'F064 ' + randomUUID() })
    assert.equal(created.status, 201, await created.clone().text())
    const key = await created.json()
    ids.push(key.id)
    assert.equal(Boolean(key.api_key), type === 'publishable')
    const revealed = await call(`${base}/${key.id}?reveal=true`)
    assert.equal(revealed.status, 200)
    const value = (await revealed.json()).api_key
    assert.ok(value.startsWith(`os_${type}_`))
    const invoke = () =>
      fetch(root + `/project/${fixture.ref}/rest/v1/`, { headers: { apikey: value } })
    const invoked = await invoke()
    assert.equal(invoked.status, 200, await invoked.text())
    if (type === 'secret') {
      const denied = await fetch(root + `/project/${fixture.ref}/rest/v1/`, {
        headers: { apikey: value, origin: 'https://example.com' },
      })
      assert.equal(denied.status, 403)
    }
    const revoked = await call(`${base}/${key.id}`, 'DELETE')
    assert.equal(revoked.status, 204)
    assert.equal((await invoke()).status, 401, 'revoked keys fail immediately')
    ids.splice(ids.indexOf(key.id), 1)
  }
  const denied = await fetch(root + base, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'publishable', name: 'Unauthorized' }),
  })
  assert.equal(denied.status, 401)
  console.log(
    'F064 opaque keys passed: create/reveal, masked secret, native REST access, browser-secret denial, immediate revocation and unauthenticated denial.'
  )
} finally {
  for (const id of ids) await call(base + '/' + id, 'DELETE')
}
