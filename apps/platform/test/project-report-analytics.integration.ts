import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
const f = JSON.parse(await readFile(process.env.OPENSTEAD_REPORT_FIXTURE!, 'utf8'))
const session = await (
  await fetch('http://localhost:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: f.email, password: f.password }),
  })
).json()
assert.ok(session.access_token)
async function query(sql: string, token = session.access_token, ref = f.ref) {
  const params = new URLSearchParams({
    sql,
    iso_timestamp_start: new Date(Date.now() - 3600000).toISOString(),
    iso_timestamp_end: new Date().toISOString(),
  })
  const r = await fetch(
    `http://localhost:8083/platform/projects/${ref}/analytics/endpoints/logs.all?${params}`,
    { headers: { Authorization: 'Bearer ' + token } }
  )
  return { status: r.status, body: await r.json() }
}
test('collected gateway requests support original nested report SQL and filters', async () => {
  assert.equal((await fetch(`http://localhost:8083/project/${f.ref}/auth/v1/health`)).status, 200)
  const joins =
    'from edge_logs t cross join unnest(metadata) as m cross join unnest(m.request) as request cross join unnest(m.response) as response cross join unnest(request.headers) as headers'
  const result = await query(
    `select cast(timestamp_trunc(t.timestamp,hour) as datetime) as timestamp,count(t.id) as count ${joins} where request.path = '/auth/v1/health' and identifier='${f.ref}' group by timestamp order by timestamp asc`
  )
  assert.equal(result.status, 200)
  assert.ok(result.body.result.some((r: { count: number }) => r.count > 0))
  const excluded = await query(
    `select count(*) as count ${joins} where request.path = '/not-a-real-report-route'`
  )
  assert.equal(excluded.status, 200)
  assert.equal(excluded.body.result[0].count, 0)
  assert.equal((await query('delete from events')).status, 400)
  assert.equal((await query('select count(*) from edge_logs', 'invalid')).status, 401)
  assert.notEqual(
    (await query('select count(*) from edge_logs', session.access_token, '00000000000000000000'))
      .status,
    200
  )
})
