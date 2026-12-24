import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { app } from '../src/app.ts'
import { sql } from '../src/database.ts'
import { config } from '../src/config.ts'
assert.notEqual(config.NODE_ENV, 'production')
const fixture = JSON.parse(readFileSync('/tmp/openstead-f056-browser.json'))
const login = await fetch('http://localhost:9999/token?grant_type=password', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: fixture.email, password: fixture.password }),
})
const auth = await login.json()
assert(auth.access_token)
const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + auth.access_token }
const base = `/platform/projects/${fixture.ref}/content`,
  id = randomUUID()
async function call(path, method = 'GET', body) {
  const r = await app.request(path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await r.json()
  assert(r.ok, `${method} failed: ${r.status} ${data.message}`)
  return data
}
try {
  const payload = {
    id,
    name: 'F072 Disposable Notebook',
    type: 'notebook',
    visibility: 'project',
    content: {
      schema_version: 1,
      cells: [
        { _tag: 'markdown_cell', text: 'Notebook acceptance' },
        { _tag: 'database_cell', sql: 'select 1 as result', row_limit: 100 },
      ],
    },
  }
  const created = await call(base, 'PUT', payload)
  assert.equal(created.content.cells.length, 2)
  assert(created.content.cells[0]._id)
  const read = await call(base + '/item/' + id)
  assert.equal(read.type, 'notebook')
  const listed = await call(base + '?type=notebook')
  assert(listed.data.some((row) => row.id === id))
  const content = {
    ...created.content,
    cells: [{ ...created.content.cells[0], text: 'Edited' }, created.content.cells[1]],
  }
  const changed = await call(base, 'PUT', { ...payload, content })
  assert.equal(changed.content.cells[0]._id, created.content.cells[0]._id)
  const forged = await app.request(base, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      ...payload,
      content: {
        schema_version: 1,
        cells: [{ _tag: 'markdown_cell', _id: randomUUID(), text: 'forged' }],
      },
    }),
  })
  assert.equal(forged.status, 400)
  console.log('PASS notebook create/read/list/edit, stable cell IDs and forged identity rejection')
} finally {
  await call(base + '?ids=' + id, 'DELETE')
  await sql.end()
}
