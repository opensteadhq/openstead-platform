import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import { app } from '../src/app.ts'
import { sql, migrate } from '../src/database.ts'
import { runProjectLogDrains } from '../src/project-log-drains.ts'
import { recordRealtimeGateway } from '../src/project-service-logs.ts'
await migrate()
const f = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE, 'utf8'))
const session = await (
  await fetch('http://localhost:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(f),
  })
).json()
const headers = {
    authorization: 'Bearer ' + session.access_token,
    'content-type': 'application/json',
  },
  path = '/platform/projects/' + f.ref + '/analytics/log-drains'
let fail = true
const received = []
const sink = createServer(async (req, res) => {
  const parts = []
  for await (const p of req) parts.push(p)
  let bytes = Buffer.concat(parts)
  if (req.headers['content-encoding'] === 'gzip') bytes = gunzipSync(bytes)
  received.push({
    id: req.headers['x-openstead-delivery-id'],
    events: JSON.parse(bytes.toString()),
  })
  res.writeHead(fail ? 503 : 200)
  res.end()
})
await new Promise((r) => sink.listen(8094, '127.0.0.1', r))
let token
try {
  const r = await app.request('http://local' + path, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'Disposable delivery acceptance',
      type: 'webhook',
      config: { url: 'http://127.0.0.1:8094/', http: 'http1', gzip: true },
    }),
  })
  assert.equal(r.status, 201)
  token = (await r.json()).token
  const edited = await app.request('http://local' + path + '/' + token, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      name: 'Disposable delivery edited',
      description: 'F069 lifecycle',
      type: 'webhook',
      config: { url: 'http://127.0.0.1:8094/', http: 'http1', gzip: true },
    }),
  })
  assert.equal(edited.status, 200)
  assert.equal((await edited.json()).name, 'Disposable delivery edited')
  recordRealtimeGateway(f.ref, 200, 'F069 disposable delivery test')
  await runProjectLogDrains()
  let [d] = await sql`select * from openstead.project_log_drains where token=${token}`
  assert.equal(d.attempts, 1)
  assert.ok(d.last_error)
  const cursor = d.cursor_time
  fail = false
  await sql`update openstead.project_log_drains set next_attempt=now() where token=${token}`
  await runProjectLogDrains()
  ;[d] = await sql`select * from openstead.project_log_drains where token=${token}`
  assert.equal(d.attempts, 0)
  assert.equal(d.last_error, null)
  assert.ok(Number(d.cursor_time) >= Number(cursor))
  assert.equal(received.length, 2)
  assert.equal(received[0].id, received[1].id)
  assert.ok(received[1].events.some((e) => e.event_message === 'F069 disposable delivery test'))
  await runProjectLogDrains()
  assert.equal(received.length, 2)
  console.log(
    'Real HTTP log delivery, gzip, failure retry, stable delivery ID, cursor advancement and no replay passed'
  )
} finally {
  if (token) await app.request('http://local' + path + '/' + token, { method: 'DELETE', headers })
  await new Promise((r) => sink.close(r))
  await sql.end()
}
