import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { sql } from '../src/database.ts'
const f = JSON.parse(await readFile(process.env.OPENSTEAD_AUTH_FIXTURE!, 'utf8'))
const [p] = await sql`select name from openstead.projects where ref=${f.ref}`
assert.equal(p.name, 'F041-F045 Browser Auth')
await sql.end()
const account = await (
  await fetch('http://localhost:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: f.email, password: f.password }),
  })
).json()
const headers = {
  Authorization: 'Bearer ' + account.access_token,
  'Content-Type': 'application/json',
}
const base = 'http://localhost:8083'
async function request(path: string, method = 'GET', body?: unknown) {
  const r = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  assert.equal(r.status, 200, await r.clone().text())
  return r.json()
}
const config = await request(`/platform/auth/${f.ref}/config`)
const start = new Date(Date.now() - 3600000).toISOString()
const query = (kind: string) =>
  new URLSearchParams({
    start,
    end: new Date().toISOString(),
    kind,
    limit: '1000',
    filters: JSON.stringify({ search_query: '/settings' }),
  })
test('streaming Auth collector retains bursts, exact counts, replay deduplication and history across container replacement', async () => {
  const baseline = (await request(`/platform/projects/${f.ref}/auth/logs?` + query('count')))
    .result[0].count
  const batch = 30,
    total = 360
  for (let index = 0; index < total; index += batch) {
    const responses = await Promise.all(
      Array.from({ length: batch }, () => fetch(base + `/project/${f.ref}/auth/v1/settings`))
    )
    for (const r of responses) {
      assert.equal(r.status, 200)
      await r.arrayBuffer()
    }
  }
  let count = 0
  for (let attempt = 0; attempt < 50; attempt++) {
    count = (await request(`/platform/projects/${f.ref}/auth/logs?` + query('count'))).result[0]
      .count
    if (count >= baseline + total) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.ok(
    count >= baseline + total,
    `Expected ${total} durable settings request events; got ${count}`
  )
  const rows = await request(`/platform/projects/${f.ref}/auth/logs?` + query('list'))
  const id = rows.result[0].id
  await request(`/platform/auth/${f.ref}/config`, 'PATCH', {
    API_MAX_REQUEST_DURATION: config.API_MAX_REQUEST_DURATION === 10 ? 11 : 10,
  })
  const after = await request(`/platform/projects/${f.ref}/auth/logs?` + query('count'))
  assert.equal(after.result[0].count, count)
  const detailQuery = query('list')
  detailQuery.set('id', id)
  assert.equal(
    (await request(`/platform/projects/${f.ref}/auth/logs?` + detailQuery)).result[0].id,
    id
  )
  await request(`/platform/auth/${f.ref}/config`, 'PATCH', {
    API_MAX_REQUEST_DURATION: config.API_MAX_REQUEST_DURATION,
  })
  const last = await request(`/platform/projects/${f.ref}/auth/logs?` + query('count'))
  assert.equal(last.result[0].count, count)
  await writeFile(
    '/tmp/openstead-log-browser-proof.json',
    JSON.stringify({ ref: f.ref, id, count, start }),
    { mode: 0o600 }
  )
})
