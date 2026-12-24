import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isTableQuery, planTableQuery } from '../src/table-query-plan.ts'

test('table routing includes large-value reads without allowing unrelated query names', () => {
  for (const name of [
    'table-editor',
    'table-columns',
    'foreign-key-constraints',
    'row-large-values',
    'table-row-delete-all',
  ]) {
    assert.equal(isTableQuery(name), true, `${name} must be routed through the table broker`)
  }
  assert.equal(isTableQuery('database-size'), false)
})
test('table planning uses PostgreSQL syntax for strings, comments and UTF-8 statement offsets', async () => {
  const plan = await planTableQuery(
    "begin; select 'Lagos; 日本' as value; /* ; */ select 'second' as value; commit;"
  )
  assert.equal(plan.write, false)
  assert.equal(plan.statements.length, 2)
  assert.match(plan.statements[0].sql, /Lagos; 日本/)
  assert.match(plan.statements[1].sql, /select 'second'/)
})
test('data-changing CTEs require write access even when the outer statement selects', async () => {
  assert.equal(
    (
      await planTableQuery(
        'with removed as (delete from public.items returning *) select * from removed'
      )
    ).write,
    true
  )
  assert.equal((await planTableQuery("select 'delete from public.items' as value")).write, false)
})
test('table operations retain local role impersonation without allowing connection or transaction changes', async () => {
  assert.equal(
    (
      await planTableQuery(
        "set local role anon; select set_config('request.jwt.claims','{}',true); select * from items"
      )
    ).write,
    false
  )
  await assert.rejects(planTableQuery('set session authorization postgres; select 1'))
  await assert.rejects(planTableQuery('rollback; select 1'))
  await assert.rejects(planTableQuery("copy items to program 'echo nope'"))
})

test('sequence-changing SELECT calls require write access', async () => {
  assert.equal(
    (await planTableQuery("select pg_catalog.setval('public.items_id_seq',42,true)")).write,
    true
  )
  assert.equal((await planTableQuery("select nextval('public.items_id_seq')")).write, true)
})

test('table counts allow the session-local helper and classify it as a write', async () => {
  const plan = await planTableQuery(
    "create or replace function pg_temp.count_estimate(query text) returns integer language plpgsql as $$ begin return 1; end $$; select pg_temp.count_estimate('select 1');"
  )
  assert.equal(plan.write, true)
  assert.equal(plan.statements.length, 2)
  await assert.rejects(
    planTableQuery("create function public.arbitrary() returns int language sql as 'select 1'")
  )
})
test('preflight EXPLAIN permits reads and still recognizes analyzed data changes', async () => {
  assert.equal((await planTableQuery('explain select * from public.items')).write, false)
  assert.equal((await planTableQuery('explain analyze delete from public.items')).write, true)
})

test('table definitions permit only the original session-local catalog helper names', async () => {
  for (const name of ['pg_get_coldef', 'pg_get_tabledef']) {
    const plan = await planTableQuery(
      `create or replace function pg_temp.${name}() returns text language sql as 'select current_user::text'`
    )
    assert.equal(plan.write, true)
  }
  await assert.rejects(
    planTableQuery(
      "create function public.pg_get_tabledef() returns text language sql as 'select current_user::text'"
    )
  )
  await assert.rejects(
    planTableQuery(
      "create function pg_temp.unrelated() returns text language sql as 'select current_user::text'"
    )
  )
})

test('F024 editor planning supports project SQL while preserving write classification and unsafe statement rejection', async () => {
  assert.equal(
    (await planTableQuery('create view public.items_view as select 1 as id', 'editor')).write,
    true
  )
  assert.equal(
    (
      await planTableQuery(
        "create function public.value() returns int language sql as 'select 24'",
        'editor'
      )
    ).write,
    true
  )
  assert.equal((await planTableQuery('show server_version', 'editor')).write, false)
  assert.equal((await planTableQuery('select 24 into public.copy', 'editor')).write, true)
  assert.equal(
    (await planTableQuery('select * from public.items for update', 'editor')).write,
    true
  )
  await assert.rejects(planTableQuery("copy public.items to program 'echo blocked'", 'editor'))
  await assert.rejects(planTableQuery('create database escaped', 'editor'))
  await assert.rejects(planTableQuery('set session authorization openstead_admin', 'editor'))
})

test('F026 object planning routes catalog operations and enforces writes for object DDL', async () => {
  const statements = [
    [
      'database-function-create',
      "create function public.answer() returns int language sql as 'select 26'",
    ],
    [
      'database-function-update',
      "create or replace function public.answer() returns int language sql as 'select 27'",
    ],
    ['functions-delete', 'drop function public.answer()'],
    ['index-create', 'create index on public.items(id)'],
    ['index-delete', 'drop index public.items_id_idx'],
    ['publication-create', 'create publication changes for table public.items'],
    ['publication-update', "alter publication changes set (publish='insert')"],
    ['view-delete', 'drop view public.items_view'],
    ['materialized-view-delete', 'drop materialized view public.items_materialized'],
    ['fdw-drop-foreign-table', 'drop foreign table public.remote_items'],
  ]
  for (const [name, statement] of statements) {
    assert.equal(isTableQuery(name), true)
    assert.equal((await planTableQuery(statement, 'objects')).write, true)
  }
  for (const name of ['database-functions', 'indexes', 'publications', 'view-definition']) {
    assert.equal(isTableQuery(name), true)
    assert.equal((await planTableQuery('select 26', 'objects')).write, false)
  }
  await assert.rejects(planTableQuery('create database escaped', 'objects'))
  await assert.rejects(planTableQuery('alter system set port=5433', 'objects'))
  await assert.rejects(planTableQuery('set session authorization openstead_admin', 'objects'))
})

test('F027 policy and role DDL is always classified as a write', async () => {
  for (const [name, query] of [
    [
      'database-policy-create',
      'create policy visible on public.items for select to anon using(id=1)',
    ],
    ['database-policy-update', 'alter policy visible on public.items using(id=2)'],
    ['policy-delete', 'drop policy visible on public.items'],
    ['roles-create', 'create role project_reader nologin'],
    ['roles-update', 'alter role project_reader noinherit'],
    ['roles-delete', 'drop role project_reader'],
    ['table-privileges-grant', 'grant select on public.items to project_reader'],
    ['column-privileges-revoke', 'revoke select(label) on public.items from project_reader'],
    ['table-owner-update', 'alter table public.items owner to project_reader'],
  ]) {
    assert.equal(isTableQuery(name), true, name)
    assert.equal((await planTableQuery(query)).write, true, name)
  }
})

test('F028 event trigger SQL becomes structured operations while functions remain ordinary project SQL', async () => {
  const plan = await planTableQuery(
    "create function public.audit() returns event_trigger language plpgsql as $$begin end$$;create event trigger audit on ddl_command_end when tag in ('CREATE TABLE') execute function public.audit();alter event trigger audit disable;drop event trigger if exists audit",
    'objects'
  )
  assert.equal(plan.write, true)
  assert.equal(plan.statements[0].eventTrigger, undefined)
  assert.deepEqual(plan.statements[1].eventTrigger, {
    kind: 'create',
    name: 'audit',
    event: 'ddl_command_end',
    schema: 'public',
    function: 'audit',
    tags: ['CREATE TABLE'],
  })
  assert.deepEqual(plan.statements[2].eventTrigger, { kind: 'alter', name: 'audit', enabled: 'D' })
  assert.deepEqual(plan.statements[3].eventTrigger, { kind: 'drop', name: 'audit', missing: true })
})

test('native wrapper and Vault operations use the project SQL broker with write classification', async () => {
  for (const name of [
    'fdws',
    'create-fdw',
    'update-fdw',
    'delete-fdw',
    'fdw-import-foreign-schema',
    'vault-secret-create',
    'vault-secrets',
  ])
    assert.equal(isTableQuery(name), true)
  assert.equal(isTableQuery('arbitrary-fdw-admin'), false)
  assert.equal((await planTableQuery("select vault.create_secret('test')")).write, true)
  assert.equal(
    (
      await planTableQuery(
        "select vault.update_secret('00000000-0000-0000-0000-000000000000', 'test')"
      )
    ).write,
    true
  )
  assert.equal((await planTableQuery('select * from vault.decrypted_secrets')).write, false)
  assert.equal(
    (
      await planTableQuery(
        "create server test foreign data wrapper iceberg_wrapper options (warehouse 'test')"
      )
    ).write,
    true
  )
  assert.equal(
    (await planTableQuery('import foreign schema test from server test into public')).write,
    true
  )
})

test('integration SQL routes preserve write checks for mutating extension functions', async () => {
  for (const name of [
    'cron-jobs',
    'database-cron-job-create',
    'list-queues',
    'database-queue-messages-send',
  ])
    assert.equal(isTableQuery(name), true)
  for (const query of [
    "select cron.schedule('test','* * * * *','select 1')",
    "select pgmq.read('test',30,1)",
    "select pgmq.send('test','{}'::jsonb)",
    "select net.http_get('https://example.com')",
  ])
    assert.equal((await planTableQuery(query)).write, true)
  assert.equal((await planTableQuery('select pgmq.list_queues()')).write, false)
})
test('report search path is restricted and transaction-local', async () => {
  const plan = await planTableQuery('set search_path to public, extensions; select 1', 'report')
  assert.equal(plan.statements[0].sql, 'set local search_path to public, extensions')
  assert.equal(plan.write, false)
  await assert.rejects(planTableQuery('set search_path to attacker; select 1', 'report'))
  await assert.rejects(planTableQuery('set search_path to public, extensions; select 1'))
})
