import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, after } from 'node:test'
import { migrate, sql } from '../src/database.ts'
import { runGitHubBranches } from '../src/github-branch-worker.ts'

await migrate()
const delivery = randomUUID()
after(async () => {
  await sql`delete from openstead.github_branch_jobs where delivery_id=${delivery}`
  await sql.end()
})
test('a disconnected integration persists bounded failure without creating projects', async () => {
  const [{ count: before }] = await sql`select count(*)::int as count from openstead.projects`
  const [job] =
    await sql`insert into openstead.github_branch_jobs(delivery_id,connection_id,commit_sha,pr_number,branch_name,action) values(${delivery},-1,${'a'.repeat(40)},1,'disposable','preview') returning id`
  for (let i = 0; i < 6; i++) await runGitHubBranches()
  const [result] =
    await sql`select status,attempts,error from openstead.github_branch_jobs where id=${job.id}`
  assert.equal(result.status, 'failed')
  assert.equal(result.attempts, 5)
  assert.ok(result.error)
  assert.equal((await sql`select count(*)::int as count from openstead.projects`)[0].count, before)
})
