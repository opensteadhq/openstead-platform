import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const fixture = JSON.parse(
  readFileSync(process.env.OPENSTEAD_TEST_FIXTURE ?? '/tmp/openstead-f056-browser.json')
)
const { app } = await import('../src/app.ts')
const { sql } = await import('../src/database.ts')
const { branchDatabase } = await import('../src/project-branch-runtime.ts')
const { docker } = await import('../src/project-runtime.ts')
const auth = await (
  await fetch('http://localhost:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: fixture.email, password: fixture.password }),
  })
).json()
assert(auth.access_token, 'Fixture login failed')
const ref = fixture.ref,
  base = `/platform/replication/${ref}`
const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.access_token}` }
async function api(path, method = 'GET', body) {
  const r = await app.request(path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  })
  const result = await r.json()
  assert(r.ok, `${method} ${path}: ${r.status} ${JSON.stringify(result)}`)
  return result
}
const [p] = await sql`select * from openstead.projects where ref=${ref}`
assert(p, 'Test project not found')
const db = branchDatabase(p),
  suffix = Date.now().toString(36),
  table = `f070_${suffix}`,
  pub = `f070_pub_${suffix}`
let pipeline,
  sourceCreated = false
const existing = await api(base + '/sources')
try {
  await db.unsafe(`CREATE TABLE public.${table}(id integer primary key, value text not null)`)
  await db.unsafe(`INSERT INTO public.${table} VALUES(1,'initial')`)
  const source = await api(base + '/tenants-sources', 'POST')
  sourceCreated = existing.sources.length === 0
  const tables = await api(`/platform/replication/v2/${ref}/sources/${source.source_id}/tables`)
  const selected = tables.tables.find((t) => t.name === table)
  assert(selected)
  await api(
    `/platform/replication/v2/${ref}/sources/${source.source_id}/publications/${pub}`,
    'PUT',
    {
      type: 'tables',
      tables: [{ id: selected.id }],
      operations: ['insert', 'update', 'delete', 'truncate'],
      publish_via_partition_root: true,
    }
  )
  const validation = await api(base + '/pipelines/validate', 'POST', {
    source_id: source.source_id,
    config: { publication_name: pub },
  })
  assert.deepEqual(validation.validation_failures, [])
  const destination = {
    clickhouse: {
      url: process.env.OPENSTEAD_ETL_TEST_ENDPOINT,
      user: 'default',
      database: 'default',
    },
  }
  assert(
    destination.clickhouse.url,
    'Set OPENSTEAD_ETL_TEST_ENDPOINT to the disposable local ClickHouse HTTP endpoint.'
  )
  pipeline = await api(base + '/destinations-pipelines', 'POST', {
    source_id: source.source_id,
    destination_name: 'F070 Disposable Integration',
    destination_config: destination,
    pipeline_config: { publication_name: pub },
  })
  assert((await api(base + '/pipelines')).pipelines.some((p) => p.id === pipeline.pipeline_id))
  await api(
    base + `/destinations-pipelines/${pipeline.destination_id}/${pipeline.pipeline_id}`,
    'POST',
    {
      source_id: source.source_id,
      destination_name: 'F070 Edited Integration',
      destination_config: destination,
      pipeline_config: { publication_name: pub },
    }
  )
  await api(base + `/pipelines/${pipeline.pipeline_id}/start`, 'POST')
  async function query(statement) {
    return (
      await docker(['exec', 'openstead-f070-clickhouse', 'clickhouse-client', '--query', statement])
    ).trim()
  }
  async function until(check) {
    for (let i = 0; i < 90; i++) {
      try {
        if (await check()) return
      } catch {}
      await new Promise((r) => setTimeout(r, 1000))
    }
    throw new Error('Timed out waiting for replication')
  }
  await until(
    async () =>
      (await query(
        `SELECT value FROM public_${table.replaceAll('_', '__')}__current WHERE id=1`
      )) === 'initial'
  )
  const live = await api(base + `/pipelines/${pipeline.pipeline_id}/replication-status`)
  assert.equal(live.apply_lag.active, true)
  assert.equal(typeof live.apply_lag.confirmed_flush_lsn_bytes, 'number')
  await db.unsafe(`UPDATE public.${table} SET value='updated' WHERE id=1`)
  await db.unsafe(`INSERT INTO public.${table} VALUES(2,'inserted')`)
  await until(
    async () =>
      (await query(
        `SELECT value FROM public_${table.replaceAll('_', '__')}__current WHERE id=1`
      )) === 'updated' &&
      (await query(`SELECT count() FROM public_${table.replaceAll('_', '__')}__current`)) === '2'
  )
  await api(base + `/pipelines/${pipeline.pipeline_id}/stop`, 'POST')
  assert.equal(
    (await api(base + `/pipelines/${pipeline.pipeline_id}/status`)).status.name,
    'stopped'
  )
  await api(base + `/pipelines/${pipeline.pipeline_id}/start`, 'POST')
  await db.unsafe(`DELETE FROM public.${table} WHERE id=2`)
  await until(
    async () =>
      (await query(`SELECT count() FROM public_${table.replaceAll('_', '__')}__current`)) === '1'
  )
  if (process.env.OPENSTEAD_ETL_EXPECT_JOURNAL === 'true') {
    const { ingestPipelineJournal } = await import('../src/project-pipeline-metering.ts')
    await ingestPipelineJournal({
      id: pipeline.pipeline_id,
      project_ref: ref,
      organization_id: p.organization_id,
    })
    const usage =
      await sql`select metric,sum(quantity)::float8 as bytes from openstead.pipeline_usage_events where pipeline_id=${pipeline.pipeline_id} group by metric`
    assert(usage.some((row) => row.metric === 'PIPELINES_COPY_BACKFILL_DATA' && row.bytes > 0))
    assert(usage.some((row) => row.metric === 'PIPELINES_REPLICATED_DATA' && row.bytes > 0))
    console.log('PASS real acknowledged copy and streaming bytes imported from the engine journal')
  }
  console.log(
    'PASS create, edit, initial copy, live insert/update/delete, stop, restart, durable resume'
  )
} finally {
  if (pipeline)
    await api(
      base + `/destinations-pipelines/${pipeline.destination_id}/${pipeline.pipeline_id}`,
      'DELETE'
    )
  await db.unsafe(`DROP PUBLICATION IF EXISTS ${pub}`)
  await db.unsafe(`DROP TABLE IF EXISTS public.${table}`)
  if (sourceCreated) {
    await api(base + '/tenants', 'DELETE')
    assert.equal((await db`select to_regnamespace('etl') is null as absent`)[0].absent, true)
    assert.equal(
      (
        await db`select count(*)::int as total from pg_event_trigger where evtname='supabase_etl_ddl_message_trigger'`
      )[0].total,
      0
    )
    assert.equal(
      (
        await db`select count(*)::int as total from pg_roles where rolname ~ '^openstead_etl_[a-f0-9]{24}$'`
      )[0].total,
      0
    )
    await db`create schema etl`
    await db`create table etl.f070_cleanup_guard(id integer primary key)`
    await db`insert into etl.f070_cleanup_guard values(1)`
    await api(base + '/tenants-sources', 'POST')
    const blocked = await app.request(base + '/tenants', { method: 'DELETE', headers })
    assert.equal(blocked.status, 409)
    assert.equal((await db`select count(*)::int as total from etl.f070_cleanup_guard`)[0].total, 1)
    await db`drop table etl.f070_cleanup_guard`
    await db`drop schema etl`
    await api(base + '/tenants', 'DELETE')
    console.log('PASS source disable preserves a customer-owned etl schema and its rows')
  }
  await db.end()
  await sql.end()
  console.log('Disposable pipeline, source publication, table, and slots cleaned up')
}
