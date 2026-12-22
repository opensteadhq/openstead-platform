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
