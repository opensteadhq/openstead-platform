import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runReportQuery } from '../src/report-query-engine.ts'
const events = [200, 401, 500].map((status, i) => ({
  id: String(i),
  timestamp: 1798113600000000,
  source: 'edge_logs',
  event_message: '',
  metadata: [
    {
      request: [
        { path: i === 0 ? '/auth/v1/token' : '/rest/v1/items', method: 'GET', headers: [{}] },
      ],
      response: [{ status_code: status, origin_time: i + 1, headers: [{}] }],
    },
  ],
}))
test('original nested metadata filters and aggregation remain effective', async () => {
  const result = await runReportQuery(
    `select response.status_code as status_code,count(t.id) as count from edge_logs t cross join unnest(metadata) as m cross join unnest(m.response) as response cross join unnest(m.request) as request where response.status_code >= 400 and request.path = '/rest/v1/items' group by response.status_code order by status_code`,
    events
  )
  assert.deepEqual(result, [
    { status_code: 401, count: 1 },
    { status_code: 500, count: 1 },
  ])
})
test('rejects writes and multiple statements', async () => {
  for (const query of ['delete from events', 'select 1; drop table events', 'pragma database_list'])
    await assert.rejects(async () => runReportQuery(query, events))
})
test('Auth provider filters preserve grouping', async () => {
  const rows = await runReportQuery(
    `select timestamp_trunc(timestamp,hour) as timestamp,count(*) as count from auth_logs where json_value(event_message,"$.provider") in ('google') group by timestamp`,
    [
      {
        id: 'a',
        timestamp: 1798113600000000,
        source: 'auth_logs',
        event_message: '{"provider":"google"}',
        metadata: [],
      },
      {
        id: 'b',
        timestamp: 1798113600000000,
        source: 'auth_logs',
        event_message: '{"provider":"github"}',
        metadata: [],
      },
    ]
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0].count, 1)
})
test('literal contents cannot be rewritten as SQL fields or comments', async () => {
  const value = "request.path -- drop; 'quoted'"
  const literal = "'" + value.replaceAll("'", "''") + "'"
  const rows = await runReportQuery(
    `select count(*) as count from auth_logs where json_value(event_message,'$.provider') = ${literal}`,
    [
      {
        id: '1',
        timestamp: 1,
        source: 'auth_logs',
        event_message: JSON.stringify({ provider: value }),
        metadata: [],
      },
    ]
  )
  assert.equal(rows[0].count, 1)
})
test('percentile, regex and cache filters use collected values', async () => {
  const rows = await runReportQuery(
    `select countif(response.status_code>=400) as errors,avg(response.origin_time) as latency from edge_logs t cross join unnest(metadata) as m cross join unnest(m.response) as response cross join unnest(m.request) as request where regexp_contains(request.path,'^/rest/')`,
    events
  )
  assert.equal(rows[0].errors, 2)
  assert.equal(rows[0].latency, 2.5)
})
test('quoted report filters preserve comparisons and multiple predicates', async () => {
  for (const [operator, value, expected] of [
    ['=', 401, 1],
    ['!=', 401, 2],
    ['>=', 400, 2],
    ['<=', 401, 2],
    ['>', 401, 1],
    ['<', 401, 1],
  ] as const) {
    const query =
      'select count(*) as count from edge_logs t cross join unnest(metadata) as m cross join unnest(m.response) as response cross join unnest(m.request) as request where `response`.`status_code` ' +
      operator +
      ' ' +
      value
    const rows = await runReportQuery(query, events)
    assert.equal(rows[0].count, expected)
  }
})
test('pipeline logs retain source and pipeline ID filters', async () => {
  const rows = await runReportQuery(
    "select id from etl_replication_logs t where json_value(to_json_string(t), '$.pipeline_id_v2')='pipeline_a'",
    [
      {
        id: 'a',
        timestamp: 1798113600000000,
        source: 'etl_replication_logs',
        event_message: 'copy',
        metadata: [{ pipeline_id_v2: 'pipeline_a' }],
      },
      {
        id: 'b',
        timestamp: 1798113600000000,
        source: 'etl_replication_logs',
        event_message: 'copy',
        metadata: [{ pipeline_id_v2: 'pipeline_b' }],
      },
    ]
  )
  assert.deepEqual(rows, [{ id: 'a' }])
})

test('storage cache misses group on request fields instead of JSON iterator columns', async () => {
  const query = `
    select r.path as path, r.search as search, count(id) as count
    from edge_logs f
    cross join unnest(f.metadata) as m
    cross join unnest(m.request) as r
    cross join unnest(m.response) as res
    cross join unnest(res.headers) as h
    where starts_with(r.path, '/storage/v1/object') and h.cf_cache_status in ('MISS')
    group by path, search
    order by count desc
    limit 12
  `
  const path = '/storage/v1/object/public/test'
  const cacheEvents = ['MISS', 'HIT'].map((cache) => ({
    ...events[0],
    id: cache,
    metadata: [{ request: [{ path, search: '' }], response: [{ headers: [{ cf_cache_status: cache }] }] }],
  }))
  assert.deepEqual(await runReportQuery(query, cacheEvents), [{ path, search: '', count: 1 }])
})

test('reports scan more than 10000 relevant requests and exclude unrelated logs', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const directory = mkdtempSync(join(tmpdir(), 'openstead-report-'))
  const path = join(directory, 'logs.sqlite')
  const db = new DatabaseSync(path)
  try {
    db.exec('create table logs(id text, timestamp integer, log_type text, event_message text, metadata text)')
    const insert = db.prepare('insert into logs values(?,?,?,?,?)')
    db.exec('begin')
    for (let i = 0; i < 12000; i++) {
      insert.run('request-' + i, 1000000, 'edge', '', JSON.stringify({
        pathname: '/rest/v1/items', method: 'GET', status: 200, duration_ms: 2,
      }))
      insert.run('postgres-' + i, 1000000, 'postgres', '', '{}')
    }
    insert.run('outside', 2000000, 'edge', '', '{}')
    db.exec('commit')
    const source = { path, ref: 'sample', start: 1000, end: 2000, types: ['edge'] }
    const rows = await runReportQuery(
      'select timestamp_trunc(t.timestamp,hour) as timestamp,count(t.id) as count from edge_logs t cross join unnest(metadata) as m cross join unnest(m.response) as response cross join unnest(m.request) as request cross join unnest(request.headers) as headers group by timestamp',
      [], source
    )
    assert.deepEqual(rows, [{ timestamp: 0, count: 12000 }])
    assert.deepEqual(await runReportQuery('select count(*) as count from postgres_logs', [], source), [{ count: 0 }])
  } finally {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('log viewer resolves event ids, named fields and ISO chart boundaries', async () => {
  const list = await runReportQuery(
    'select id, timestamp, request.method, response.status_code from edge_logs cross join unnest(metadata) as m cross join unnest(m.request) as request cross join unnest(m.response) as response order by timestamp desc limit 100',
    events
  )
  assert.equal(list.length, 3)
  assert.equal(list[0].method, 'GET')
  assert.deepEqual(list.map((r) => r.id).sort(), ['0', '1', '2'])
  for (const source of ['supavisor_logs', 'postgrest_logs', 'postgres_logs']) {
    const rows = await runReportQuery(
      `select timestamp_trunc(t.timestamp, minute) as timestamp,count(*) as count, from ${source} t where t.timestamp > '2026-01-01T00:00:00Z' group by timestamp`,
      [
        { ...events[0], source },
        { ...events[1], source, timestamp: 1000 },
      ]
    )
    assert.equal(rows[0]?.count, 1)
  }
})
