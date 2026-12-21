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
