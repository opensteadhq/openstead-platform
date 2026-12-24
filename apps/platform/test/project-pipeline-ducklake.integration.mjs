import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { app } from '../src/app.ts'
import { sql } from '../src/database.ts'
import { branchDatabase } from '../src/project-branch-runtime.ts'
import { config } from '../src/config.ts'
import { ingestPipelineJournal } from '../src/project-pipeline-metering.ts'

assert.notEqual(config.NODE_ENV, 'production', 'Use only disposable local fixtures.')
assert(process.env.OPENSTEAD_ETL_ALL_IMAGE, 'Configure the full connector engine.')
assert(
  process.env.OPENSTEAD_ETL_DESTINATION_FILE,
  'Provide a disposable DuckLake destination file.'
)
assert(process.env.OPENSTEAD_DUCKLAKE_READER, 'Provide an independent DuckDB reader executable.')
assert(process.env.OPENSTEAD_DUCKLAKE_READER_SCRIPT, 'Provide the DuckDB reader script.')
const fixture = JSON.parse(
  readFileSync(process.env.OPENSTEAD_TEST_FIXTURE ?? '/tmp/openstead-f056-browser.json')
)
const destination = JSON.parse(readFileSync(process.env.OPENSTEAD_ETL_DESTINATION_FILE))
assert(
  destination.ducklake &&
    destination.ducklake.catalog_url === process.env.OPENSTEAD_ETL_TEST_CATALOG
)
const ref = fixture.ref,
  base = `/platform/replication/${ref}`
const [project] = await sql`select * from openstead.projects where ref=${ref}`
assert(project)
const db = branchDatabase(project),
  suffix = Date.now().toString(36),
  table = `f070_ducklake_${suffix}`,
  publication = `f070_ducklake_pub_${suffix}`
const run = promisify(execFile)
let token,
  expires = 0,
  pipeline,
  sourceCreated = false
async function api(path, method = 'GET', body) {
  if (Date.now() > expires) {
    const response = await fetch('http://localhost:9999/token?grant_type=password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: fixture.email, password: fixture.password }),
      signal: AbortSignal.timeout(10000),
    })
    assert.equal(response.status, 200)
    const auth = await response.json()
    token = auth.access_token
    expires = Date.now() + (auth.expires_in - 30) * 1000
  }
  const response = await app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const result = await response.json()
  assert(
    response.ok,
    `${method} ${path} failed (${response.status}): ${result.message ?? 'Unexpected response'}`
  )
  return result
}
async function query(statement) {
  const { stdout } = await run(
    process.env.OPENSTEAD_DUCKLAKE_READER,
    [process.env.OPENSTEAD_DUCKLAKE_READER_SCRIPT, statement],
    { timeout: 60000, maxBuffer: 1048576 }
  )
  return JSON.parse(stdout)
}
async function until(check) {
  let lastError
  for (let count = 0; count < 60; count++) {
    try {
      if (await check()) return
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error('DuckLake replication did not reach the expected state.', { cause: lastError })
}
try {
  const existing = await api(base + '/sources')
  await db.unsafe(`create table public.${table}(id integer primary key,value text not null)`)
  await db.unsafe(`insert into public.${table} values(1,'initial')`)
  const source = await api(base + '/tenants-sources', 'POST')
  sourceCreated = existing.sources.length === 0
  const { tables } = await api(`/platform/replication/v2/${ref}/sources/${source.source_id}/tables`)
  const selected = tables.find((row) => row.name === table)
  assert(selected)
  await api(
    `/platform/replication/v2/${ref}/sources/${source.source_id}/publications/${publication}`,
    'PUT',
    {
      type: 'tables',
      tables: [{ id: selected.id }],
      operations: ['insert', 'update', 'delete', 'truncate'],
      publish_via_partition_root: true,
    }
  )
  const body = {
    source_id: source.source_id,
    destination_name: 'F070 Disposable DuckLake',
    destination_config: destination,
    pipeline_config: {
      publication_name: publication,
      max_table_sync_workers: 1,
      max_copy_connections_per_table: 1,
    },
  }
  pipeline = await api(base + '/destinations-pipelines', 'POST', body)
  const path = base + `/destinations-pipelines/${pipeline.destination_id}/${pipeline.pipeline_id}`
  const edit = { ducklake: { ...destination.ducklake } }
  for (const field of ['catalog_url', 's3_access_key_id', 's3_secret_access_key'])
    delete edit.ducklake[field]
  await api(path, 'POST', {
    ...body,
    destination_config: edit,
    destination_name: 'F070 Edited DuckLake',
  })
  const visible = JSON.stringify(await api(base + `/destinations/${pipeline.destination_id}`))
  assert(!visible.includes(destination.ducklake.catalog_url))
  assert(!visible.includes('s3_secret_access_key'))
  await api(base + `/pipelines/${pipeline.pipeline_id}/start`, 'POST')
  await until(
    async () =>
      (await query(`select value from lake.public.${table} where id=1`))[0]?.[0] === 'initial'
  )
  await db.unsafe(`update public.${table} set value='updated' where id=1`)
  await db.unsafe(`insert into public.${table} values(2,'inserted')`)
  await until(
    async () =>
      JSON.stringify(await query(`select id,value from lake.public.${table} order by id`)) ===
      JSON.stringify([
        [1, 'updated'],
        [2, 'inserted'],
      ])
  )
  await api(base + `/pipelines/${pipeline.pipeline_id}/stop`, 'POST')
  assert.equal(
    (await api(base + `/pipelines/${pipeline.pipeline_id}/status`)).status.name,
    'stopped'
  )
  assert.equal((await query(`select count(*) from lake.public.${table}`))[0][0], 2)
  await db.unsafe(`delete from public.${table} where id=2`)
  await api(base + `/pipelines/${pipeline.pipeline_id}/start`, 'POST')
  await until(async () => (await query(`select count(*) from lake.public.${table}`))[0][0] === 1)
  await ingestPipelineJournal({
    id: pipeline.pipeline_id,
    project_ref: ref,
    organization_id: project.organization_id,
  })
  const usage =
    await sql`select metric,sum(quantity)::float8 as bytes from openstead.pipeline_usage_events where pipeline_id=${pipeline.pipeline_id} group by metric`
  assert(usage.some((row) => row.metric === 'PIPELINES_COPY_BACKFILL_DATA' && row.bytes > 0))
  assert(usage.some((row) => row.metric === 'PIPELINES_REPLICATED_DATA' && row.bytes > 0))
  await api(path, 'DELETE')
  pipeline = undefined
  assert.equal((await query(`select value from lake.public.${table} where id=1`))[0][0], 'updated')
  console.log(
    'PASS DuckLake create/edit, initial copy, insert/update/delete, stop/restart, durable usage and destination preservation after deletion'
  )
} finally {
  if (pipeline)
    await api(
      base + `/destinations-pipelines/${pipeline.destination_id}/${pipeline.pipeline_id}`,
      'DELETE'
    )
  await db.unsafe(`drop publication if exists ${publication}`)
  await db.unsafe(`drop table if exists public.${table}`)
  if (sourceCreated) await api(base + '/tenants', 'DELETE')
  await db.end()
  await sql.end()
}
