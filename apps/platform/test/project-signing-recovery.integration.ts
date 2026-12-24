import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { sql } from '../src/database.ts'
import { recoverSigningKeyRollouts } from '../src/project-signing-keys.ts'
const f = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(f.ref, 'ed8e9bc6f07a67cc376c')
const action = 'project.signing_key_recovery_test'
try {
  await sql`insert into openstead.project_signing_key_rollouts(project_ref,action) values(${f.ref},${action})`
  await recoverSigningKeyRollouts()
  const deadline = Date.now() + 90000
  while (
    (await sql`select 1 from openstead.project_signing_key_rollouts where project_ref=${f.ref}`)
      .length &&
    Date.now() < deadline
  )
    await new Promise((r) => setTimeout(r, 250))
  assert.equal(
    (await sql`select 1 from openstead.project_signing_key_rollouts where project_ref=${f.ref}`)
      .length,
    0
  )
  assert.ok(
    (
      await sql`select 1 from openstead.audit_events where action=${action} and details->>'project_ref'=${f.ref} and details->>'recovered'='true'`
    ).length
  )
  console.log('F064 durable rollout recovery reconciled native services and recorded completion.')
} finally {
  await sql`delete from openstead.project_signing_key_rollouts where project_ref=${f.ref} and action=${action}`
  await sql.end()
}
