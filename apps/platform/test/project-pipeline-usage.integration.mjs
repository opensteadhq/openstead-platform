import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { app } from '../src/app.ts'
import { sql } from '../src/database.ts'
import { config } from '../src/config.ts'
assert.notEqual(config.NODE_ENV, 'production', 'Use only a disposable local account.')
const fixture = JSON.parse(
  readFileSync(process.env.OPENSTEAD_TEST_FIXTURE ?? '/tmp/openstead-f056-browser.json')
)
const login = await fetch('http://localhost:9999/token?grant_type=password', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: fixture.email, password: fixture.password }),
  signal: AbortSignal.timeout(10000),
})
assert.equal(login.status, 200)
const { access_token } = await login.json()
assert(access_token)
const headers = { Authorization: 'Bearer ' + access_token }
const [project] =
  await sql`select p.organization_id,o.slug from openstead.projects p join openstead.organizations o on o.id=p.organization_id where p.ref=${fixture.ref}`
const id = randomUUID()
try {
  await sql`insert into openstead.pipeline_usage_events(id,organization_id,project_ref,pipeline_id,metric,quantity,occurred_at) values(${id},${project.organization_id},${fixture.ref},${id},'PIPELINES_COPY_BACKFILL_DATA',1000000000,now())`
  for (const suffix of ['', '/daily']) {
    const response = await app.request(`/platform/organizations/${project.slug}/usage${suffix}`, {
      headers,
    })
    assert.equal(response.status, 200)
    const { usages } = await response.json()
    const copy = usages.find((row) => row.metric === 'ETL_COPY_BACKFILL_DATA')
    assert(copy && copy.usage >= 1 && copy.usage_original >= 1000000000)
    if (!suffix) {
      assert.equal(copy.pricing_strategy, 'UNIT')
      assert(
        copy.project_allocations.some((row) => row.ref === fixture.ref && row.usage >= 1000000000)
      )
    }
  }
  const period = await app.request(`/platform/organizations/${project.slug}/billing/subscription`, {
    headers,
  })
  assert.equal(period.status, 200)
  const subscription = await period.json()
  assert.equal(subscription.plan.id, 'free')
  assert(subscription.current_period_end > subscription.current_period_start)
  const permission = await (
    await app.request('/platform/profile/permissions/v2', { headers })
  ).json()
  assert(
    permission.organizations
      .find((row) => row.slug === project.slug)
      .permissions.includes('billing_read')
  )
  assert.equal((await app.request(`/platform/organizations/${project.slug}/usage`)).status, 401)
  console.log(
    'PASS original usage metric IDs, byte units, per-project allocations, daily totals, billing period and owner permission contract'
  )
} finally {
  await sql`delete from openstead.pipeline_usage_events where id=${id}`
  await sql.end()
}
