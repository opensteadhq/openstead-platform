import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { sql, migrate } from '../src/database.ts'
import { runGitHubBranches } from '../src/github-branch-worker.ts'
import { sealGitHubToken } from '../src/github-client.ts'
import { branchDatabase } from '../src/project-branch-runtime.ts'
const f = JSON.parse(await readFile(process.env.OPENSTEAD_BRANCH_TEST_FIXTURE, 'utf8'))
await migrate()
let sha = 'a'.repeat(40),
  connection,
  authorization,
  branch
const native = globalThis.fetch
const migrations = [
  {
    name: '20260101000000_first.sql',
    query: 'create table public.github_first(id integer primary key)',
  },
]
globalThis.fetch = async (input, init) => {
  const u = String(input)
  if (!u.startsWith('https://api.github.com/')) return native(input, init)
  if (u.includes('/pulls/7'))
    return Response.json({
      state: 'open',
      head: { sha, repo: { id: 7181 } },
      base: { ref: 'main' },
    })
  if (u.includes('/contents/supabase/migrations?'))
    return Response.json(
      migrations.map((m) => ({
        type: 'file',
        name: m.name,
        path: 'supabase/migrations/' + m.name,
        size: m.query.length,
      }))
    )
  const m = migrations.find((m) => u.includes('/' + m.name + '?'))
  if (m)
    return Response.json({ encoding: 'base64', content: Buffer.from(m.query).toString('base64') })
  throw Error('Unexpected provider request')
}
async function wait(ref) {
  for (let n = 0; n < 180; n++) {
    const [p] = await sql`select * from openstead.projects where ref=${ref}`
    if (p.status === 'ACTIVE_HEALTHY') return p
    assert.notEqual(p.status, 'INIT_FAILED')
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw Error('runtime timeout')
}
async function enqueue(action) {
  const [j] =
    await sql`insert into openstead.github_branch_jobs(delivery_id,connection_id,commit_sha,pr_number,branch_name,action) values(${randomUUID()},${connection},${sha},7,'feature',${action}) returning id`
  return j.id
}
async function run(id) {
  for (let n = 0; n < 180; n++) {
    await runGitHubBranches()
    const [j] = await sql`select * from openstead.github_branch_jobs where id=${id}`
    if (j.status === 'succeeded') return
    assert.notEqual(j.status, 'failed', j.error)
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw Error('job timeout')
}
try {
  await wait(f.ref)
  const [a] =
    await sql`insert into openstead.github_authorizations(user_id,sender_id,username,access_encrypted) values(${f.userId},7181,'disposable',${sealGitHubToken('disposable-provider-token')}) returning id`
  authorization = a.id
  const [c] =
    await sql`insert into openstead.github_connections(project_ref,authorization_id,installation_id,repository_id,repository_name,default_branch,new_branch_per_pr) values(${f.ref},${a.id},7181,7181,'test/disposable','main',true) returning id`
  connection = c.id
  await run(await enqueue('preview'))
  const [b] =
    await sql`select project_ref from openstead.project_branches where parent_project_ref=${f.ref}`
  branch = b.project_ref
  let db = branchDatabase(await wait(branch))
  assert.ok((await db`select to_regclass('public.github_first') as name`)[0].name)
  await db`insert into public.github_first values(9)`
  await db.end()
  console.log('PR create passed')
  sha = 'b'.repeat(40)
  migrations.push({
    name: '20260102000000_second.sql',
    query: 'create table public.github_second(id integer primary key)',
  })
  await run(await enqueue('preview'))
  db = branchDatabase(await wait(branch))
  assert.equal((await db`select id from public.github_first`)[0].id, 9)
  assert.ok((await db`select to_regclass('public.github_second') as name`)[0].name)
  assert.equal(
    (await db`select count(*)::int as n from supabase_migrations.schema_migrations`)[0].n,
    2
  )
  await db.end()
  console.log('PR update passed; existing data preserved')
  await run(await enqueue('delete'))
  assert.equal(
    (await sql`select status from openstead.projects where ref=${branch}`)[0].status,
    'REMOVED'
  )
  assert.equal(
    (await sql`select 1 from openstead.project_branches where project_ref=${branch}`).length,
    0
  )
  console.log('PR close cleanup passed')
} finally {
  globalThis.fetch = native
  await sql`delete from openstead.github_branch_jobs where connection_id=${connection ?? -1}`
  if (connection) await sql`delete from openstead.github_connections where id=${connection}`
  if (authorization)
    await sql`delete from openstead.github_authorizations where id=${authorization}`
  const session = await (
    await native('http://localhost:9999/token?grant_type=password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(f),
    })
  ).json()
  for (const path of ['/platform/projects/' + f.ref, '/platform/organizations/' + f.org]) {
    const r = await native('http://localhost:8083' + path, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + session.access_token },
    })
    console.log('Cleanup', r.status)
  }
  await sql`delete from auth.users where id=${f.userId} and email=${f.email}`
  await sql.end()
}
