import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { docker } from '../src/project-runtime.ts'
const f = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(f.ref, 'ed8e9bc6f07a67cc376c')
const a = await (
  await fetch('http://127.0.0.1:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: f.email, password: f.password }),
  })
).json()
const path = `http://localhost:8083/platform/projects/${f.ref}/runtime/logs`,
  headers = { authorization: 'Bearer ' + a.access_token, 'content-type': 'application/json' }
const query = {
  start: new Date(Date.now() - 60000).toISOString(),
  end: new Date(Date.now() + 60000).toISOString(),
  kind: 'list',
  limit: 1000,
  filters: [{ column: 'log_type', operator: 'eq', value: 'postgres' }],
}
await docker([
  'exec',
  `openstead-project-${f.ref}-db`,
  'psql',
  '-U',
  'postgres',
  '-d',
  'postgres',
  '-c',
  'select openstead_f065_disposable_missing_function();',
]).catch(() => {})
let rows: Record<string, unknown>[] = []
for (let n = 0; n < 40; n++) {
  const r = await fetch(path, { method: 'POST', headers, body: JSON.stringify(query) })
  assert.equal(r.status, 200, await r.clone().text())
  rows = (await r.json()).result
  if (
    rows.some((row) =>
      String(row.event_message).includes('openstead_f065_disposable_missing_function')
    )
  )
    break
  await new Promise((r) => setTimeout(r, 250))
}
assert.ok(
  rows.some((row) =>
    String(row.event_message).includes('openstead_f065_disposable_missing_function')
  ),
  'native error persisted and queried'
)
assert.equal(
  (
    await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(query),
    })
  ).status,
  401
)
const r = await fetch(path, {
  method: 'POST',
  headers,
  body: JSON.stringify({ ...query, kind: 'facets' }),
})
assert.equal(r.status, 200)
assert.ok(
  (await r.json()).result.some(
    (row: { facet: string; count: number }) => row.facet === 'total' && row.count > 0
  )
)
console.log('F065 native Postgres log collection, query/facets and unauthorized denial passed.')
