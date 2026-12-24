import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test, after } from 'node:test'
import { sql } from '../src/database.ts'
import { branchDatabase, branchDiff } from '../src/project-branch-runtime.ts'
import type { RuntimeProject } from '../src/project-runtime.ts'

const fixture = JSON.parse(await readFile(process.env.OPENSTEAD_BRANCH_TEST_FIXTURE!, 'utf8'))
const [parent] = await sql<
  RuntimeProject[]
>`select * from openstead.projects where ref=${fixture.ref}`
const [branch] = await sql<
  RuntimeProject[]
>`select * from openstead.projects where ref=${fixture.branch}`
assert.equal(parent.name, 'F061 Disposable Main')
assert.equal(branch.name, 'f061-browser-verified')
assert.equal(parent.status, 'ACTIVE_HEALTHY')
assert.equal(branch.status, 'ACTIVE_HEALTHY')
const main = branchDatabase(parent),
  preview = branchDatabase(branch)
const login = await fetch('http://localhost:9999/token?grant_type=password', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: fixture.email, password: fixture.password }),
})
assert.ok(login.ok)
const session = await login.json()
const call = (path: string, method = 'GET', body?: object) =>
  fetch('http://localhost:8083' + path, {
    method,
    headers: {
      authorization: 'Bearer ' + session.access_token,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  })
const base = '/v1/branches/' + branch.ref
after(async () => {
  await main.end()
  await preview.end()
  await sql.end()
})
test('real clone has the main schema without production rows and native branch metadata', async () => {
  assert.equal(await branchDiff(parent, branch), '')
  assert.equal((await preview`select count(*)::int as n from public.baseline`)[0].n, 0)
  assert.equal(
    (await main`select value from public.baseline where id=1`)[0].value,
    'main preserved'
  )
  const list = await (await call('/v1/projects/' + parent.ref + '/branches')).json()
  assert.ok(
    list.some(
      (b: { is_default: boolean; project_ref: string }) =>
        b.is_default && b.project_ref === parent.ref
    )
  )
  assert.ok(list.some((b: { project_ref: string }) => b.project_ref === branch.ref))
  const detail = await (await call('/platform/projects/' + branch.ref)).json()
  assert.equal(detail.parent_project_ref, parent.ref)
  const roots = await (await call('/platform/projects')).json()
  assert.ok(!roots.some((p: { ref: string }) => p.ref === branch.ref))
})
test('reset restores schema and migration history and removes only branch data', async () => {
  await main`create schema if not exists supabase_migrations`
  await main`create table if not exists supabase_migrations.schema_migrations(version text primary key, statements text[], name text, checksum text)`
  await main`insert into supabase_migrations.schema_migrations values('100',ARRAY['select 1'],'baseline','baseline-checksum') on conflict do nothing`
  await preview`create table public.discard_on_reset(id integer)`
  await preview`alter table public.baseline add column discard text`
  await preview`insert into public.baseline values(20,'preview only','discard')`
  const r = await call(base + '/reset', 'POST', {})
  assert.equal(r.status, 200, await r.text())
  assert.equal(await branchDiff(parent, branch), '')
  assert.equal((await preview`select count(*)::int as n from public.baseline`)[0].n, 0)
  assert.equal(
    (await preview`select name from supabase_migrations.schema_migrations where version='100'`)[0]
      .name,
    'baseline'
  )
  assert.equal((await main`select count(*)::int as n from public.baseline`)[0].n, 1)
  assert.deepEqual(
    (await preview`select version from supabase_migrations.schema_migrations order by version`).map(
      (r) => r.version
    ),
    (await main`select version from supabase_migrations.schema_migrations order by version`).map(
      (r) => r.version
    )
  )
})
test('merge applies live schema changes once while preserving main data', async () => {
  await preview`create table public.branch_feature(id integer primary key)`
  await preview`alter table public.baseline add column added_by_branch text default 'merged'`
  await preview`insert into public.baseline(id,value) values(30,'not production data')`
  const diff = await call(base + '/diff')
  assert.equal(diff.status, 200)
  assert.match(await diff.text(), /branch_feature/)
  const r = await call(base + '/merge', 'POST', {})
  assert.equal(r.status, 200, await r.text())
  assert.equal(
    (await main`select added_by_branch from public.baseline where id=1`)[0].added_by_branch,
    'merged'
  )
  assert.equal((await main`select count(*)::int as n from public.baseline`)[0].n, 1)
  const [before] = await main`select count(*)::int as n from supabase_migrations.schema_migrations`
  const again = await call(base + '/merge', 'POST', {})
  assert.equal(again.status, 200, await again.text())
  assert.equal(
    (await main`select count(*)::int as n from supabase_migrations.schema_migrations`)[0].n,
    before.n
  )
})
test('main schema drift blocks merge until a reset updates the baseline', async () => {
  await main`alter table public.baseline add column main_only text`
  const r = await call(base + '/merge', 'POST', {})
  assert.equal(r.status, 409)
  const reset = await call(base + '/reset', 'POST', {})
  assert.equal(reset.status, 200, await reset.text())
  assert.equal(await branchDiff(parent, branch), '')
})
test('failed schema application rolls back all DDL and the migration entry', async () => {
  await main`insert into public.baseline(id,value) values(2,'main preserved')`
  await preview`create table public.rollback_marker(id integer)`
  await preview`create unique index baseline_value_unique on public.baseline(value)`
  const [before] = await main`select count(*)::int as n from supabase_migrations.schema_migrations`
  try {
    const r = await call(base + '/merge', 'POST', {})
    assert.equal(r.status, 500)
    assert.equal(
      (await main`select to_regclass('public.rollback_marker') as relation`)[0].relation,
      null
    )
    assert.equal(
      (await main`select count(*)::int as n from supabase_migrations.schema_migrations`)[0].n,
      before.n
    )
  } finally {
    await main`delete from public.baseline where id=2`
  }
  const reset = await call(base + '/reset', 'POST', {})
  assert.equal(reset.status, 200, await reset.text())
})
test('readonly membership cannot mutate or delete branches', async () => {
  await sql`update openstead.memberships set role='readonly' where organization_id=${fixture.organization_id} and user_id=${fixture.userId}`
  try {
    for (const [path, method, body] of [
      [base + '/merge', 'POST', {}],
      [base + '/reset', 'POST', {}],
      [base, 'PATCH', { persistent: true }],
      [base, 'DELETE', undefined],
    ] as const) {
      assert.equal((await call(path, method, body)).status, 403)
    }
    assert.equal((await call(base)).status, 200)
  } finally {
    await sql`update openstead.memberships set role='owner' where organization_id=${fixture.organization_id} and user_id=${fixture.userId}`
  }
})
