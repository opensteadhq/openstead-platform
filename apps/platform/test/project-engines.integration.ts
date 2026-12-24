import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { sql } from '../src/database.ts'
import { openRuntimeSecrets } from '../src/project-runtime.ts'
import { runtimeApiKey } from '../src/project-gateway.ts'
// Opt-in only: this named disposable fixture is restarted and its temporary artifacts removed.
const fixture = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
const [p] = await sql`select * from openstead.projects where ref=${fixture.ref}`
assert.equal(p?.name, 'F046-F050 Browser Storage')
assert.equal(p?.ref, '300b3dcd0dc9ed1e7d7e')
const session = await (
  await fetch('http://127.0.0.1:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: fixture.email, password: fixture.password }),
  })
).json()
assert.ok(session.access_token)
const headers = {
  authorization: `Bearer ${session.access_token}`,
  'content-type': 'application/json',
}
const service = await runtimeApiKey(
  p.ref,
  'service_role',
  openRuntimeSecrets(p.runtime_secrets).jwtSecret
)
const anon = await runtimeApiKey(p.ref, 'anon', openRuntimeSecrets(p.runtime_secrets).jwtSecret)
assert.equal(
  await runtimeApiKey(p.ref, 'service_role', openRuntimeSecrets(p.runtime_secrets).jwtSecret),
  service
)
const base = 'http://127.0.0.1:8083',
  storage = `/platform/storage/${p.ref}`
const bucket = `acceptance-${Date.now()}`,
  functions = `/v1/projects/${p.ref}/functions`
async function req(path: string, method = 'GET', body?: unknown, auth = headers) {
  return fetch(base + path, {
    method,
    headers: auth,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  })
}
async function ok(path: string, method = 'GET', body?: unknown, auth = headers) {
  const r = await req(path, method, body, auth),
    text = await r.text()
  assert.ok(r.ok, `${method} ${path}: ${r.status} ${text}`)
  return text ? JSON.parse(text) : null
}
async function vector(action: string, body: unknown) {
  return ok(`/project/${p.ref}/storage/v1/vector/${action}`, 'POST', body, {
    authorization: `Bearer ${service}`,
    'content-type': 'application/json',
  })
}
async function deploy(source: string) {
  const form = new FormData()
  form.set('metadata', JSON.stringify({ entrypoint_path: 'index.ts' }))
  form.append('file', new Blob([source], { type: 'text/plain' }), 'index.ts')
  return fetch(base + functions + '/deploy?slug=' + bucket, {
    method: 'POST',
    headers: { authorization: headers.authorization },
    body: form,
    signal: AbortSignal.timeout(60000),
  })
}
const invoke = () =>
  ok(`/project/${p.ref}/functions/v1/${bucket}`, 'GET', undefined, {
    authorization: `Bearer ${anon}`,
    'content-type': 'application/json',
  })
async function waitForStatus(status: string) {
  for (let attempt = 0; attempt < 180; attempt++) {
    const rows: { status: string; initialization_error: string | null }[] =
      await sql`select status,initialization_error from openstead.projects where ref=${p.ref}`
    if (rows[0].status === status) return
    assert.ok(!rows[0].status.endsWith('_FAILED'), JSON.stringify(rows[0]))
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw Error(`Project did not reach ${status} before its lifecycle deadline`)
}
const config = `/platform/projects/${p.ref}/config/realtime`
let initial: Record<string, unknown> | undefined
let tokenId: string | undefined
try {
  const scoped = await ok('/platform/profile/scoped-access-tokens', 'POST', {
    name: bucket,
    organization_slugs: [fixture.org],
    permissions: ['storage_read', 'realtime_config_read', 'edge_functions_read'],
  })
  tokenId = scoped.id
  const scopedHeaders = {
    authorization: `Bearer ${scoped.token}`,
    'content-type': 'application/json',
  }
  for (const path of [
    storage + '/analytics-buckets',
    storage + '/vector-buckets',
    config,
    functions,
  ])
    await ok(path, 'GET', undefined, scopedHeaders)
  assert.equal(
    (await req(storage + '/vector-buckets', 'POST', { bucketName: bucket }, scopedHeaders)).status,
    403
  )
  assert.equal((await req(config, 'PATCH', { connection_pool: 3 }, scopedHeaders)).status, 403)
  assert.equal(
    (await req(functions + '/never-created', 'DELETE', undefined, scopedHeaders)).status,
    403
  )
  assert.equal(
    (await req('/v1/projects/a866ee048a544292e42d/functions', 'GET', undefined, scopedHeaders))
      .status,
    404
  )
  const wrongKey = await runtimeApiKey('0'.repeat(20), 'anon', randomBytes(32).toString('hex'))
  const deniedStorage = await req(`/project/${p.ref}/storage/v1/bucket`, 'GET', undefined, {
    authorization: `Bearer ${wrongKey}`,
    'content-type': 'application/json',
  })
  assert.ok([400, 401, 403].includes(deniedStorage.status))
  assert.match(JSON.stringify(await deniedStorage.json()), /jwt|signature|token/i)
  console.log(
    'Scoped read tokens cannot write or cross projects; native Storage rejects foreign project keys'
  )
  assert.equal((await fetch(base + storage + '/vector-buckets')).status, 401)
  await ok(storage + '/analytics-buckets', 'POST', { bucketName: bucket })
  await ok(storage + `/analytics-buckets/${bucket}/namespaces`, 'POST', { namespace: 'acceptance' })
  await ok(storage + `/analytics-buckets/${bucket}/namespaces/acceptance/tables`, 'POST', {
    name: 'preserved',
    fields: [{ id: 1, name: 'id', type: 'long', required: true }],
  })
  console.log('Analytics catalog, namespace and table created')
  await ok(storage + '/vector-buckets', 'POST', { bucketName: bucket })
  await ok(storage + `/vector-buckets/${bucket}/indexes`, 'POST', {
    indexName: 'preserved',
    dataType: 'float32',
    dimension: 3,
    distanceMetric: 'cosine',
    metadataKeys: [],
  })
  await vector('PutVectors', {
    vectorBucketName: bucket,
    indexName: 'preserved',
    vectors: [{ key: 'saved', data: { float32: [1, 0, 0] }, metadata: { label: 'preserved' } }],
  })
  const indexes = await ok(storage + `/vector-buckets/${bucket}/indexes`)
  assert.equal(indexes.indexes[0].dimension, 3)
  assert.equal(indexes.indexes[0].vectorBucketName, bucket)
  assert.equal(indexes.indexes[0].distanceMetric, 'cosine')
  console.log('Vector metadata and real vector persisted')
  const deployed = await deploy('Deno.serve(() => Response.json({preserved: true}))')
  assert.ok(deployed.ok, await deployed.text())
  const before = await ok(functions + '/' + bucket)
  assert.equal((await fetch(base + `/project/${p.ref}/functions/v1/${bucket}`)).status, 401)
  assert.equal((await invoke()).preserved, true)
  assert.equal((await deploy('invalid typescript @@@')).status, 400)
  assert.equal((await ok(functions + '/' + bucket)).version, before.version)
  assert.equal((await invoke()).preserved, true)
  assert.equal((await req(functions + '/' + bucket, 'PATCH', { import_map: true })).status, 400)
  console.log('Native function auth, invocation and failed-deploy rollback verified')
  initial = await ok(config)
  await ok(config, 'PATCH', { connection_pool: 3 })
  await ok(`/platform/projects/${p.ref}/restart`, 'POST', {})
  await waitForStatus('ACTIVE_HEALTHY')
  assert.equal(
    await runtimeApiKey(p.ref, 'service_role', openRuntimeSecrets(p.runtime_secrets).jwtSecret),
    service
  )
  assert.equal((await ok(config)).connection_pool, 3)
  const tables = await ok(storage + `/analytics-buckets/${bucket}/namespaces/acceptance/tables`)
  assert.ok(tables.data.some((t: { name: string }) => t.name === 'preserved'))
  const result = await vector('QueryVectors', {
    vectorBucketName: bucket,
    indexName: 'preserved',
    queryVector: { float32: [1, 0, 0] },
    topK: 1,
    returnMetadata: true,
  })
  assert.equal(result.vectors[0].key, 'saved')
  assert.equal(result.vectors[0].metadata.label, 'preserved')
  assert.equal((await invoke()).preserved, true)
  console.log(
    'Restart preserved Analytics tables, vectors, Realtime settings and active Edge deployment'
  )
  await ok(`/platform/projects/${p.ref}/pause`, 'POST', {})
  await waitForStatus('INACTIVE')
  assert.equal((await fetch(base + `/project/${p.ref}/functions/v1/${bucket}`)).status, 503)
  await ok(`/platform/projects/${p.ref}/restore`, 'POST', {})
  await waitForStatus('ACTIVE_HEALTHY')
  assert.equal((await invoke()).preserved, true)
  const resumedVectors = await vector('QueryVectors', {
    vectorBucketName: bucket,
    indexName: 'preserved',
    queryVector: { float32: [1, 0, 0] },
    topK: 1,
  })
  assert.equal(resumedVectors.vectors[0].key, 'saved')
  console.log('Pause blocks invocation; resume restores the native deployment and vector data')
} finally {
  if (tokenId) await ok('/platform/profile/scoped-access-tokens/' + tokenId, 'DELETE')
  if (initial) {
    const { admin_suspended_at, ...restore } = initial
    await ok(config, 'PATCH', restore)
  }
  for (const path of [
    functions + '/' + bucket,
    storage + `/vector-buckets/${bucket}/indexes/preserved`,
    storage + `/vector-buckets/${bucket}`,
    storage + `/analytics-buckets/${bucket}/namespaces/acceptance/tables/preserved`,
    storage + `/analytics-buckets/${bucket}/namespaces/acceptance`,
    storage + `/analytics-buckets/${bucket}`,
  ]) {
    const r = await req(path, 'DELETE')
    if (!r.ok && r.status !== 404) console.error('Cleanup failed', path, r.status, await r.text())
  }
  await sql.end()
  console.log('Disposable artifacts cleaned up; original settings restored')
}
