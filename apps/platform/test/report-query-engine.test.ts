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
