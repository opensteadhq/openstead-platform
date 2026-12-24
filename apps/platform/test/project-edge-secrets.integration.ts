import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { sql } from '../src/database.ts'
import { runtimeApiKey } from '../src/project-gateway.ts'
import { openRuntimeSecrets } from '../src/project-runtime.ts'
const fixture = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(fixture.name, 'F056-F060 Browser Test')
let [p] = await sql`select * from openstead.projects where ref=${fixture.ref}`
for (let attempt = 0; p.status === 'COMING_UP' && attempt < 120; attempt++) {
  await new Promise((resolve) => setTimeout(resolve, 1000))
  ;[p] = await sql`select * from openstead.projects where ref=${fixture.ref}`
}
assert.equal(p.status, 'ACTIVE_HEALTHY')
assert.equal(p.name, fixture.name)
const session = await (
  await fetch('http://127.0.0.1:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: fixture.email, password: fixture.password }),
  })
).json()
const headers = {
  authorization: 'Bearer ' + session.access_token,
  'content-type': 'application/json',
}
const root = `http://127.0.0.1:8083/v1/projects/${p.ref}`
async function request(path: string, method = 'GET', body?: unknown) {
  const session = await (
    await fetch('http://127.0.0.1:9999/token?grant_type=password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: fixture.email, password: fixture.password }),
    })
  ).json()
  headers.authorization = 'Bearer ' + session.access_token
  return fetch(root + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(240000),
  })
}
const slug = 'f056-' + randomUUID().slice(0, 8),
  name = 'F056_DISPOSABLE_CHECK'
const invoke = () =>
  fetch(`http://127.0.0.1:8083/project/${p.ref}/functions/v1/${slug}`, {
    headers: { authorization: 'Bearer ' + service },
    signal: AbortSignal.timeout(65000),
  })
const service = await runtimeApiKey(
  p.ref,
  'service_role',
  openRuntimeSecrets(p.runtime_secrets).jwtSecret
)
try {
  assert.equal((await fetch(root + '/secrets')).status, 401)
  assert.equal(
    (await request('/secrets', 'POST', [{ name: 'SUPABASE_URL', value: 'invalid' }])).status,
    400
  )
  assert.equal(
    (await request('/secrets', 'POST', [{ name: 'SB_REGION', value: 'invalid' }])).status,
    400
  )
  assert.equal(
    (
      await request('/secrets', 'POST', [
        { name: 'DUP', value: 'one' },
        { name: 'DUP', value: 'two' },
      ])
    ).status,
    400
  )
  const form = new FormData()
  form.set('metadata', JSON.stringify({ entrypoint_path: 'index.ts', verify_jwt: true }))
  form.append(
    'file',
    new Blob([
      `Deno.serve(() => Response.json({value:Deno.env.get('${name}') ?? null,region:Deno.env.get('SB_REGION')}))`,
    ]),
    'index.ts'
  )
  const deployed = await fetch(root + '/functions/deploy?slug=' + slug, {
    method: 'POST',
    headers: { authorization: headers.authorization },
    body: form,
    signal: AbortSignal.timeout(90000),
  })
  assert.ok(deployed.ok, await deployed.text())
  assert.equal((await (await invoke()).json()).value, null)
  for (const value of ['first\nvalue', 'updated-value']) {
    const r = await request('/secrets', 'POST', [{ name, value }])
    assert.equal(r.status, 204, await r.text())
    const response = await invoke()
    assert.equal(response.status, 200)
    assert.equal((await response.json()).value, value)
    const list = await (await request('/secrets')).json()
    const item = list.find((s: { name: string }) => s.name === name)
    assert.match(item.value, /^[a-f0-9]{64}$/)
    assert.ok(item.updated_at)
    assert.ok(!JSON.stringify(list).includes(value))
    const [row] = await sql`select runtime_secrets from openstead.projects where ref=${p.ref}`
    assert.ok(!row.runtime_secrets.includes(value))
  }
  const removed = await request('/secrets', 'DELETE', [name])
  assert.equal(removed.status, 204, await removed.text())
  assert.equal((await (await invoke()).json()).value, null)
  const [fn] =
    await sql`select id from openstead.edge_functions where project_ref=${p.ref} and slug=${slug}`
  const metrics = await fetch(
    `http://127.0.0.1:8083/platform/projects/${p.ref}/analytics/endpoints/functions.combined-stats?function_id=${fn.id}&interval=1hr`,
    { headers }
  )
  assert.equal(metrics.status, 200)
  const stats = await metrics.json()
  assert.ok(
    stats.result.reduce(
      (sum: number, row: { requests_count: number }) => sum + row.requests_count,
      0
    ) >= 4
  )
  assert.ok(
    stats.result.every((row: { avg_execution_time: number }) => row.avg_execution_time >= 0)
  )
  console.log(
    'Function secrets: reserved-name protection, encryption, redaction, multiline runtime injection, update and delete reconciliation passed'
  )
} finally {
  const deleted = await request('/functions/' + slug, 'DELETE')
  assert.equal(
    deleted.status,
    204,
    'function deletion must tolerate removed generations after secret rotation'
  )
  const list = await (await request('/secrets')).json()
  assert.ok(Array.isArray(list), JSON.stringify(list))
  if (list.some((s: { name: string }) => s.name === name))
    await request('/secrets', 'DELETE', [name])
  await sql.end()
}
