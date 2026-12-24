import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { sql } from '../src/database.ts'
import { openRuntimeSecrets } from '../src/project-runtime.ts'
import { runtimeApiKey } from '../src/project-gateway.ts'
const fixture = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(fixture.ref, 'ed8e9bc6f07a67cc376c')
const [p] = await sql`select * from openstead.projects where ref=${fixture.ref}`
assert.equal(p.name, 'F056-F060 Browser Test')
const auth = async () => {
  const r = await fetch('http://127.0.0.1:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: fixture.email, password: fixture.password }),
  })
  assert.ok(r.ok)
  return (await r.json()).access_token
}
const root = 'http://127.0.0.1:8083',
  slug = 'f057-' + randomUUID().slice(0, 8)
const service = await runtimeApiKey(
  p.ref,
  'service_role',
  openRuntimeSecrets(p.runtime_secrets).jwtSecret
)
let id: string | undefined
try {
  const form = new FormData()
  form.set('metadata', JSON.stringify({ entrypoint_path: 'index.ts', verify_jwt: true }))
  form.append(
    'file',
    new Blob([
      `Deno.serve(request=>{console.log('f057-console-ok');if(new URL(request.url).searchParams.has('fail')){console.error('f057-expected-error');return new Response('expected',{status:503})}return Response.json({ok:true})})`,
    ]),
    'index.ts'
  )
  const response = await fetch(`${root}/v1/projects/${p.ref}/functions/deploy?slug=${slug}`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + (await auth()) },
    body: form,
    signal: AbortSignal.timeout(120000),
  })
  const body = await response.json()
  assert.ok(response.ok, JSON.stringify(body))
  id = body.id
  assert.ok(id)
  for (const path of ['', '?fail=1']) {
    const r = await fetch(`${root}/project/${p.ref}/functions/v1/${slug}${path}`, {
      headers: { authorization: 'Bearer ' + service },
    })
    assert.equal(r.status, path ? 503 : 200)
  }
  const query = {
    function_id: id,
    start: new Date(Date.now() - 60000).toISOString(),
    end: new Date(Date.now() + 10000).toISOString(),
    kind: 'list',
    limit: 100,
  }
  let rows: Record<string, unknown>[] = []
  for (let n = 0; n < 160; n++) {
    query.end = new Date(Date.now() + 1000).toISOString()
    const r = await fetch(`${root}/platform/projects/${p.ref}/functions/logs`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + (await auth()), 'content-type': 'application/json' },
      body: JSON.stringify(query),
    })
    assert.ok(r.ok, await r.clone().text())
    rows = (await r.json()).result
    if (
      rows.some((row) => String(row.event_message).trim() === 'f057-expected-error') &&
      rows.some((row) => (row.metadata as Record<string, unknown>)?.event_type === 'Shutdown')
    )
      break
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  assert.ok(
    rows.some((row) => String(row.event_message).trim() === 'f057-console-ok'),
    'console output persisted'
  )
  assert.ok(
    rows.some(
      (row) => String(row.event_message).trim() === 'f057-expected-error' && row.level === 'error'
    ),
    'error severity persisted'
  )
  assert.ok(
    rows.some((row) => row.log_type === 'edge function' && row.status === 503),
    'failed invocation persisted'
  )
  const globalQuery = {
    ...query,
    function_id: undefined,
    filters: [{ column: 'log_type', operator: 'in', value: 'edge function,edge function runtime' }],
  }
  const globalLogs = await fetch(`${root}/platform/projects/${p.ref}/runtime/logs`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + (await auth()), 'content-type': 'application/json' },
    body: JSON.stringify(globalQuery),
  })
  assert.equal(globalLogs.status, 200, await globalLogs.clone().text())
  const globalRows = (await globalLogs.json()).result
  assert.ok(
    globalRows.some(
      (row: Record<string, unknown>) =>
        row.log_type === 'edge function' &&
        row.status === 503 &&
        (row.metadata as Record<string, unknown>)?.function_id === id
    ),
    'project-wide invocation logs preserve function identity'
  )
  assert.ok(
    globalRows.some(
      (row: Record<string, unknown>) => String(row.event_message).trim() === 'f057-expected-error'
    ),
    'project-wide runtime output is visible'
  )
  const facets = await fetch(`${root}/platform/projects/${p.ref}/runtime/logs`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + (await auth()), 'content-type': 'application/json' },
    body: JSON.stringify({
      ...globalQuery,
      kind: 'facets',
      filters: [{ column: 'log_type', operator: 'eq', value: 'postgres' }],
    }),
  })
  assert.equal(facets.status, 200, await facets.clone().text())
  assert.ok(
    (await facets.json()).result.some(
      (row: { facet: string; value: string; count: number }) =>
        row.facet === 'log_type' && row.value === 'edge function' && row.count > 0
    ),
    'source facet excludes its own filter'
  )
  const shutdown = rows.find(
    (row) => (row.metadata as Record<string, unknown>)?.event_type === 'Shutdown'
  )
  assert.ok(shutdown, 'native shutdown resource metrics persisted')
  assert.ok(Number((shutdown.metadata as Record<string, unknown>).memory_used) > 0)
  const stats = await fetch(
    `${root}/platform/projects/${p.ref}/analytics/endpoints/functions.combined-stats?function_id=${id}&interval=15min`,
    { headers: { authorization: 'Bearer ' + (await auth()) } }
  )
  assert.ok(stats.ok)
  const buckets = (await stats.json()).result
  assert.ok(buckets.some((row: Record<string, unknown>) => Number(row.avg_memory_used) > 0))
  assert.equal(
    (
      await fetch(`${root}/platform/projects/${p.ref}/functions/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(query),
      })
    ).status,
    401
  )
  console.log(
    'F057 passed: native console/error events, 200/503 invocations, CPU/memory metrics, permission boundary.'
  )
} finally {
  const response = await fetch(`${root}/v1/projects/${p.ref}/functions/${slug}`, {
    method: 'DELETE',
    headers: { authorization: 'Bearer ' + (await auth()) },
  })
  assert.ok(response.ok || response.status === 404, await response.text())
  await sql.end()
}
