import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import postgres from 'postgres'
import { docker } from '../src/project-runtime.ts'
import {
  initializeProjectIntegrations,
  postgresPreloadArguments,
} from '../src/project-integrations-runtime.ts'

const name = 'openstead-f059-' + randomBytes(6).toString('hex')
const password = randomBytes(24).toString('hex')
let admin: postgres.Sql | undefined
let customer: postgres.Sql | undefined
try {
  await docker([
    'run',
    '-d',
    '--name',
    name,
    '--memory',
    '256m',
    '--cpus',
    '0.5',
    '--tmpfs',
    '/var/lib/postgresql/data:rw,size=256m',
    '-e',
    'POSTGRES_USER=openstead_admin',
    '-e',
    'POSTGRES_PASSWORD=' + password,
    '-e',
    'POSTGRES_DB=postgres',
    '-e',
    'OPENSTEAD_VAULT_ROOT_KEY=' + randomBytes(32).toString('hex'),
    '-p',
    '127.0.0.1::5432',
    'openstead/project-postgres:17-integrations',
    ...(await postgresPreloadArguments('openstead/project-postgres:17-integrations')),
  ])
  const port = Number((await docker(['port', name, '5432/tcp'])).trim().split(':').at(-1))
  admin = postgres({
    host: '127.0.0.1',
    port,
    username: 'openstead_admin',
    password,
    database: 'postgres',
    max: 1,
    connect_timeout: 2,
  })
  let ready = false
  for (const deadline = Date.now() + 120000; Date.now() < deadline && !ready;) {
    try {
      await admin`select 1`
      ready = true
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
  if (!ready) console.error(await docker(['logs', name]))
  assert.ok(ready, 'integration database became ready')
  const [roleStatement] =
    await admin`select format('create role postgres login nosuperuser nocreatedb nocreaterole password %L',${password}::text) as sql`
  await admin.unsafe(roleStatement.sql)
  await admin`create role anon nologin`
  await admin`create role authenticated nologin`
  await admin`create role service_role nologin`
  await admin`alter database postgres owner to postgres`
  await initializeProjectIntegrations(admin)
  customer = postgres({
    host: '127.0.0.1',
    port,
    username: 'postgres',
    password,
    database: 'postgres',
    max: 1,
  })
  const [role] = await customer`select rolsuper from pg_roles where rolname=current_user`
  assert.equal(role.rolsuper, false)
  await customer`select 42 as f066_statistics_probe`
  const [statistics] =
    await customer`select count(*)::int as count from extensions.pg_stat_statements where query like '%f066_statistics_probe%'`
  assert.ok(
    statistics.count > 0,
    'project owner can read collected statement text without superuser access'
  )
  await assert.rejects(customer`select rolpassword from pg_authid`)
  await customer`create table public.f059_cron_result(id int)`
  const [job] =
    await customer`select cron.schedule('f059-check','1 second','insert into public.f059_cron_result values(1)') as id`
  let count = 0
  for (let n = 0; n < 30 && !count; n++) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    ;[{ count }] = await customer<
      { count: number }[]
    >`select count(*)::int as count from public.f059_cron_result`
  }
  assert.ok(count > 0, 'scheduled SQL executed as customer role')
  await customer`select cron.unschedule(${job.id}::bigint)`
  await customer`select pgmq.create('f059_check')`
  const [sent] = await customer`select pgmq.send('f059_check','{"test":"preserved"}'::jsonb) as id`
  const [message] = await customer`select * from pgmq.read('f059_check',30,1)`
  assert.equal(message.message.test, 'preserved')
  assert.equal(String(message.msg_id), String(sent.id))
  await customer`select pgmq.archive('f059_check',${sent.id}::bigint)`
  const [archive] = await customer`select count(*)::int as count from pgmq.a_f059_check`
  assert.equal(archive.count, 1)
  await customer`select pgmq.drop_queue('f059_check')`
  const [request] =
    await customer`select net.http_get('http://host.docker.internal:4566/_localstack/health') as id`
  let response: { status_code: number } | undefined
  for (let n = 0; n < 30 && !response; n++) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    ;[response] = await admin<
      { status_code: number }[]
    >`select status_code from net._http_response where id=${request.id}`
  }
  assert.equal(response?.status_code, 200, 'native HTTP worker delivered request')
  await admin.unsafe(
    await readFile(new URL('../runtime/postgres/webhooks.sql', import.meta.url), 'utf8')
  )
  await customer`create table public.f059_webhook(id int)`
  await customer`create trigger f059_webhook after insert on public.f059_webhook for each row execute function supabase_functions.http_request('http://host.docker.internal:4566/_localstack/health','GET','{}','{}','5000')`
  await customer`insert into public.f059_webhook values(1)`
  const [hook] =
    await admin`select request_id from supabase_functions.hooks where hook_name='f059_webhook'`
  let delivered: { status_code: number } | undefined
  for (let n = 0; n < 30 && !delivered; n++) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    ;[delivered] = await admin<
      { status_code: number }[]
    >`select status_code from net._http_response where id=${hook.request_id}`
  }
  assert.equal(delivered?.status_code, 200, 'table trigger delivered native webhook')
  console.log(
    'F059 native fork checks passed: least-privilege roles, Cron execution, queue send/read/archive, HTTP delivery.'
  )
} finally {
  await customer?.end()
  await admin?.end()
  await docker(['rm', '--force', '--volumes', name]).catch(() => {})
}
