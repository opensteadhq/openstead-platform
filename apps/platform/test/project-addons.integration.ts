import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { authLogStore, purgeAuthLogStore } from '../src/project-auth-log-store.ts'
import { parseAuthLog } from '../src/project-auth-log-format.ts'
import { purgeServiceLogs } from '../src/project-service-logs.ts'
import { sealRuntimeSecrets } from '../src/project-runtime.ts'
import { app } from '../src/app.ts'
import { sql } from '../src/database.ts'
import { tokenHash } from '../src/security.ts'
import { acceptAddon, meterProjectAddons } from '../src/project-addon-billing.ts'

after(async () => {
  await sql.end()
})

test('Pro project pricing, reports, permissions and add-on metering', async () => {
  assert.equal(process.env.NODE_ENV, 'test')
  const user = randomUUID(),
    ref = randomBytes(10).toString('hex'),
    slug = 'addon-' + ref
  const token = 'openstead_cli_' + randomUUID()
  const read = (path: string) =>
    app.request(path, { headers: { Authorization: 'Bearer ' + token } })
  const base = '/platform/projects/' + ref
  const [org] =
    await sql`insert into openstead.organizations(slug,name,billing_email) values(${slug},'Test',${slug + '@example.test'}) returning id`
  const id = org.id
  try {
    await sql`insert into auth.users(id,email,email_confirmed_at) values(${user},${slug + '@example.test'},now())`
    await sql`insert into openstead.memberships(organization_id,user_id,role) values(${id},${user},'owner')`
    await sql`insert into openstead.access_tokens(id,user_id,name,token_hash) values(gen_random_uuid(),${user},'fixture',${tokenHash(token)})`
    await sql`insert into openstead.projects(ref,organization_id,name,status,compute_size) values(${ref},${id},'Test','ACTIVE_HEALTHY','micro')`
    await sql`insert into openstead.billing_accounts(organization_id,plan,subscription_id,stripe_customer_id,subscription_status,period_start,period_end) values(${id},'pro',${'sub_' + ref},${'cus_' + ref},'active',now()-interval '1 day',now()+interval '29 days')`
    const entitlements = '/platform/organizations/' + slug + '/entitlements'
    const response = await read(entitlements)
    assert.equal(response.status, 200)
    assert.ok(
      (await response.json()).entitlements
        .find(
          (e: { feature: { key: string } }) =>
            e.feature.key === 'observability.dashboard_advanced_metrics'
        )
        .config.set.includes('auth')
    )
    const catalog = async () => {
      const response = await read(base + '/billing/addons')
      assert.equal(response.status, 200)
      return response.json()
    }
    const initial = await catalog()
    assert.equal(initial.billing.plan, 'pro')
    assert.equal(initial.selected_addons[0].variant.price, 0)
    assert.equal(initial.available_addons[0].variants[1].price, 9)
    assert.equal(initial.available_addons[1].variants[2].price, 45)
    assert.equal((await app.request(base + '/billing/addons')).status, 401)
    assert.equal((await read(base + '/read-replicas/capabilities')).status, 200)
    const params = new URLSearchParams({
      sql: 'select id, timestamp from postgrest_logs limit 10',
      iso_timestamp_start: new Date(Date.now() - 3600000).toISOString(),
      iso_timestamp_end: '',
    })
    assert.equal((await read(base + '/analytics/endpoints/logs.all?' + params)).status, 200)
    for (const name of ['pg_upgrade_logs', 'supavisor_logs', 'storage_logs', 'realtime_logs']) {
      params.set(
        'sql',
        'select id, ' +
          name +
          '.timestamp, event_message from ' +
          name +
          ' order by timestamp desc limit 100'
      )
      assert.equal((await read(base + '/analytics/endpoints/logs.all?' + params)).status, 200, name)
    }
    const time = new Date(Date.now() - 5000).toISOString()
    const authRow = parseAuthLog(
      JSON.stringify({ time, auth_event: { action: 'login' }, duration: 1500000 })
    )!
    authLogStore(ref).ingest('test', [{ timestamp: time, row: authRow }])
    params.set(
      'sql',
      `select timestamp_trunc(timestamp, minute) as timestamp,
      round(approx_quantiles(cast(json_value(event_message, "$.duration") as int64), 100)[offset(95)] / 1000000, 2) as p95
      from auth_logs where json_value(event_message, "$.auth_event.action") = 'login' group by timestamp`
    )
    const authReport = await read(base + '/analytics/endpoints/logs.all?' + params)
    assert.equal(authReport.status, 200)
    assert.equal((await authReport.json()).result[0].p95, 1.5)
    await sql`insert into openstead.project_resource_metrics(project_ref,sampled_at,cpu_percent,ram_percent,database_bytes,connections)
      values(${ref},now()-interval '1 minute',23,48,2000000,8)`
    const metrics = await read(
      base +
        '/infra-monitoring?attributes=max_cpu_usage,ram_usage,pg_database_size,disk_fs_size,pg_stat_database_num_backends'
    )
    assert.equal(metrics.status, 200)
    const usage = await metrics.json()
    assert.equal(usage.data[0].values.pg_database_size, '2000000')
    assert.equal(usage.data[0].values.pg_stat_database_num_backends, '8')
    assert.equal(usage.data[0].values.max_cpu_usage, '23')
    assert.equal(usage.data[0].values.ram_usage, '48')
    assert.equal(usage.data[0].values.disk_fs_size, undefined)
    assert.ok(usage.errors.disk_fs_size)
    if (process.env.OPENSTEAD_TEST_DB_PORT && process.env.OPENSTEAD_TEST_DB_PASSWORD) {
      const password = process.env.OPENSTEAD_TEST_DB_PASSWORD
      const secrets = sealRuntimeSecrets({
        password,
        adminPassword: password,
        authenticatorPassword: password,
        jwtSecret: randomUUID(),
        initialSql: '',
        dataApi: true,
        revokeDefaults: false,
      })
      await sql`update openstead.projects set db_port=${Number(process.env.OPENSTEAD_TEST_DB_PORT)},runtime_secrets=${secrets} where ref=${ref}`
      for (const [name, query] of [
        [
          'activity',
          "select a.pid,pg_blocking_pids(a.pid) as blocked_by from pg_stat_activity a where a.datname=current_database() and a.pid<>pg_backend_pid() and a.backend_type='client backend'",
        ],
        [
          'slow-queries-count',
          'select count(*)::int as slow_queries_count from extensions.pg_stat_statements where total_exec_time + total_plan_time > 1000',
        ],
      ]) {
        const response = await app.request(
          '/platform/pg-meta/' + ref + '/query?key=' + name + '&name=' + name,
          {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ query }),
          }
        )
        assert.equal(response.status, 200, name)
      }
    }
    assert.equal((await read('/platform/database/' + ref + '/backups/pitr/status')).status, 200)
    await sql`update openstead.organizations set mfa_enforced=true where id=${id}`
    assert.equal((await read(entitlements)).status, 403)
    assert.equal((await read(base + '/billing/addons')).status, 403)
    await sql`update openstead.organizations set mfa_enforced=false where id=${id}`
    const [job] =
      await sql`insert into openstead.project_compute_jobs(project_ref,previous_size,target_size,status) values(${ref},'nano','micro','pending') returning id`
    const accept = () => sql.begin((tx) => acceptAddon(tx, ref, user, 'ci_micro', job.id, '900'))
    await sql`update openstead.memberships set role='readonly' where user_id=${user}`
    await assert.rejects(accept)
    await sql`update openstead.memberships set role='owner' where user_id=${user}`
    await accept()
    const charges = () =>
      sql`select metric,amount_usd::float8 as amount from openstead.usage_overage_charges where organization_id=${id}`
    await meterProjectAddons(Number(id))
    assert.equal((await charges()).length, 0)
    await sql`update openstead.project_compute_jobs set status='succeeded',finished_at=now() where id=${job.id}`
    assert.equal((await catalog()).selected_addons[0].variant.price, 9)
    await meterProjectAddons(Number(id))
    await sql`update openstead.project_addon_terms set last_sample=now()-interval '1 minute' where organization_id=${id}`
    await Promise.all([meterProjectAddons(Number(id)), meterProjectAddons(Number(id))])
    const [charge] = await charges()
    assert.equal(charge.metric, 'ADDON_ci_micro')
    assert.ok(Math.abs(charge.amount - 9 / 43200) < 1e-9)
    await sql`update openstead.projects set compute_size='nano' where ref=${ref}`
    await sql`update openstead.project_addon_terms set last_sample=now()-interval '1 minute' where organization_id=${id}`
    await meterProjectAddons(Number(id))
    assert.equal((await charges())[0].amount, charge.amount)
    const epoch = randomUUID()
    const replica = randomBytes(10).toString('hex')
    await sql`insert into openstead.project_pitr(project_ref,retention_days,state,epoch) values(${ref},7,'ready',${epoch})`
    const [drain] =
      await sql`insert into openstead.project_log_drains(project_ref,name,description,config_encrypted) values(${ref},'Test','','test') returning token`
    await sql`insert into openstead.project_replicas(identifier,project_ref,status,disk_size) values(${replica},${ref},'ACTIVE_HEALTHY',2)`
    await sql.begin(async (tx) => {
      await acceptAddon(tx, ref, user, 'pitr_7', epoch, '1500')
      await acceptAddon(tx, ref, user, 'log_drain', drain.token, '1000')
      await acceptAddon(tx, ref, user, 'replica', replica, '1500')
    })
    await meterProjectAddons(Number(id))
    await sql`update openstead.project_pitr set epoch=gen_random_uuid() where project_ref=${ref}`
    await sql`update openstead.project_addon_terms set last_sample=now()-interval '1 minute' where organization_id=${id}`
    await meterProjectAddons(Number(id))
    const metered = Object.fromEntries((await charges()).map((row) => [row.metric, row.amount]))
    for (const [key, dollars] of Object.entries({ pitr_7: 15, log_drain: 10, replica: 15 })) {
      assert.ok(Math.abs(metered['ADDON_' + key] - dollars / 43200) < 1e-9, key)
    }
  } finally {
    purgeAuthLogStore(ref)
    await purgeServiceLogs(ref)
    await sql`delete from openstead.usage_overage_charges where organization_id=${id}`
    await sql`delete from openstead.projects where ref=${ref}`
    await sql`delete from openstead.organizations where id=${id}`
    await sql`delete from auth.users where id=${user}`
  }
})
