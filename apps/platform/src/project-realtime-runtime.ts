import { verificationKeys } from './project-signing-key-schema.ts'
import { createHmac } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import postgres from 'postgres'
import { SignJWT } from 'jose'
import { sql } from './database.ts'
import { docker, openRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'
import { ensureStorageControl } from './project-storage-control.ts'
import { engineImage, validateEngineImage } from './project-engine-source.ts'

export const realtimeDefaults = {
  private_only: false,
  connection_pool: 2,
  postgres_changes_pool: 2,
  max_concurrent_users: 5000,
  max_events_per_second: 100,
  max_bytes_per_second: 100000,
  max_channels_per_client: 100,
  max_joins_per_second: 100,
  max_presence_events_per_second: 100,
  max_payload_size_in_kb: 100,
  suspend: false,
  presence_enabled: true,
  admin_suspended_at: null,
}
export function realtimeAdminSecret(p: RuntimeProject) {
  return createHmac('sha256', openRuntimeSecrets(p.runtime_secrets!).jwtSecret)
    .update('realtime-admin')
    .digest('hex')
}
export async function realtimeAdmin(
  p: RuntimeProject,
  path: string,
  method = 'GET',
  body?: unknown
) {
  const token = await new SignJWT({ role: 'service_role' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1m')
    .sign(Buffer.from(realtimeAdminSecret(p)))
  return fetch(`http://127.0.0.1:${p.realtime_port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  })
}
export async function refreshRealtimeSigningKeys(p: RuntimeProject) {
  if (!/^[a-f0-9]{20}$/.test(p.ref) || !p.runtime_secrets)
    throw Error('Project credentials are unavailable.')
  const binding = await docker(['port', `openstead-project-${p.ref}-realtime`, '4000/tcp'])
  const match = /^127\.0\.0\.1:(\d+)\s*$/.exec(binding)
  if (!match) throw Error('Realtime must bind to the local gateway.')
  const port = Number(match[1])
  if (port < 1 || port > 65535) throw Error('Invalid Realtime port.')
  const secret = openRuntimeSecrets(p.runtime_secrets)
  const response = await realtimeAdmin(
    { ...p, realtime_port: port },
    '/api/tenants/' + p.ref,
    'PUT',
    { tenant: { jwt_jwks: { keys: verificationKeys(secret) } } }
  )
  if (!response.ok) throw Error('Realtime signing trust could not be refreshed.')
  await sql`update openstead.projects set realtime_port=${port} where ref=${p.ref}`
}

export async function ensureProjectRealtime(p: RuntimeProject) {
  if (!/^[a-f0-9]{20}$/.test(p.ref) || !p.runtime_secrets || !p.db_port)
    throw Error('Project database is unavailable.')
  const image = validateEngineImage(
    'realtime',
    JSON.parse(await docker(['image', 'inspect', engineImage('realtime')]))
  )
  const secret = openRuntimeSecrets(p.runtime_secrets),
    base = `openstead-project-${p.ref}`,
    name = base + '-realtime'
  const temp = await mkdtemp(join(tmpdir(), 'openstead-realtime-'))
  const names = (await docker(['ps', '-a', '--format', '{{.Names}}'])).split('\n')
  const db = postgres({
    host: '127.0.0.1',
    port: p.db_port,
    username: 'openstead_admin',
    password: secret.adminPassword,
    database: 'postgres',
    max: 1,
    connect_timeout: 5,
  })
  try {
    await db`do $$ begin if not exists(select from pg_roles where rolname='supabase_admin') then create role supabase_admin nologin; end if; if not exists(select from pg_roles where rolname='dashboard_user') then create role dashboard_user nologin; end if; end $$`
    const [publication] = await db`select 1 from pg_publication where pubname='supabase_realtime'`
    if (!publication) await db`create publication supabase_realtime`
    await db`alter publication supabase_realtime owner to postgres`
    await db`grant anon,authenticated,service_role to supabase_admin with admin true,inherit false,set false`
    const [pluginAllowlist] =
      await db`select setting from pg_settings where name='output_plugin_libraries'`
    if (pluginAllowlist) {
      const plugins = [
        ...new Set([
          ...String(pluginAllowlist.setting)
            .replaceAll('"', '')
            .split(',')
            .map((v) => v.trim())
            .filter(Boolean),
          'pgoutput',
          'wal2json',
        ]),
      ]
      if (plugins.some((value) => !/^[_a-zA-Z0-9-]+$/.test(value)))
        throw Error('Review the configured output plugins before enabling Realtime.')
      const [statement] =
        await db`select format('alter system set output_plugin_libraries to %s',string_agg(format('%I',plugin),', ')) as command from unnest(${plugins}::text[]) as plugin`
      await db.unsafe(statement.command)
      await db`select pg_reload_conf()`
    }
    await ensureStorageControl(base, secret.adminPassword, temp, names)
    if (
      (await docker([
        'exec',
        base + '-storage-control',
        'psql',
        '-U',
        'storage_control',
        '-d',
        'storage_control',
        '-tAc',
        "SELECT count(*) FROM pg_database WHERE datname='realtime'",
      ])) === '0'
    )
      await docker([
        'exec',
        base + '-storage-control',
        'createdb',
        '-U',
        'storage_control',
        'realtime',
      ])
    const env: Record<string, string> = {
      DB_HOST: base + '-storage-control',
      DB_NAME: 'realtime',
      DB_USER: 'storage_control',
      DB_PASSWORD: secret.adminPassword,
      DB_PORT: '5432',
      DB_SSL: 'false',
      DB_IP_VERSION: 'ipv4',
      DB_POOL_SIZE: '2',
      DB_ENC_KEY: realtimeAdminSecret(p).slice(0, 16),
      DB_ENC_KEY_GCM: realtimeAdminSecret(p).slice(0, 32),
      API_JWT_SECRET: realtimeAdminSecret(p),
      METRICS_JWT_SECRET: realtimeAdminSecret(p),
      SECRET_KEY_BASE: createHmac('sha512', secret.jwtSecret)
        .update('realtime-session')
        .digest('hex'),
      PORT: '4000',
      APP_NAME: 'openstead-realtime',
      ERL_AFLAGS: '+S 2:2',
      SEED_SELF_HOST: 'false',
      RUN_JANITOR: 'true',
      REGION: p.region,
      RLIMIT_NOFILE: '10000',
      CONNECT_PARTITION_SLOTS: '2',
    }
    await writeFile(
      join(temp, 'runtime.env'),
      Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n') + '\n',
      { mode: 0o600 }
    )
    if (names.includes(name)) await docker(['rm', '--force', name])
    await docker([
      'run',
      '-d',
      '--name',
      name,
      '--label',
      `openstead.project=${p.ref}`,
      '--network',
      base,
      '--restart',
      'unless-stopped',
      '--memory',
      '384m',
      '--cpus',
      '0.5',
      '--pids-limit',
      '256',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--log-opt',
      'max-size=10m',
      '--log-opt',
      'max-file=3',
      '--env-file',
      join(temp, 'runtime.env'),
      '-p',
      '127.0.0.1::4000',
      image,
    ])
    const port = Number((await docker(['port', name, '4000/tcp'])).split(':').at(-1))
    let ready = false
    for (let i = 0; i < 240 && !ready; i++) {
      try {
        ready = (
          await fetch(`http://127.0.0.1:${port}/healthcheck`, { signal: AbortSignal.timeout(1000) })
        ).ok
      } catch {}
      if (!ready) await new Promise((r) => setTimeout(r, 500))
    }
    if (!ready) throw Error('Realtime did not become healthy.')
    const response = await realtimeAdmin(
      { ...p, realtime_port: port },
      `/api/tenants/${p.ref}`,
      'PUT',
      {
        tenant: {
          ...realtimeDefaults,
          external_id: p.ref,
          name: p.ref,
          jwt_secret: secret.jwtSecret,
          ...(verificationKeys(secret).length
            ? { jwt_jwks: { keys: verificationKeys(secret) } }
            : {}),
          extensions: [
            {
              type: 'postgres_cdc_rls',
              settings: {
                db_name: 'postgres',
                db_host: base + '-db',
                db_user: 'openstead_admin',
                db_password: secret.adminPassword,
                db_port: '5432',
                region: p.region,
                db_pool: Number(p.realtime_config?.connection_pool ?? 2),
                subcriber_pool_size: Number(p.realtime_config?.postgres_changes_pool ?? 2),
                poll_interval_ms: 100,
                poll_max_record_bytes: 1048576,
                ssl_enforced: false,
              },
            },
          ],
        },
      }
    )
    if (!response.ok)
      throw Error(
        `Realtime tenant initialization failed (${response.status}): ${(await response.text()).slice(0, 500)}`
      )
    const migration = await docker([
      'exec',
      name,
      '/app/bin/realtime',
      'rpc',
      `tenant = Realtime.Api.get_tenant_by_external_id("${p.ref}"); case Realtime.Tenants.Migrations.run_migrations(tenant) do result when result in [:ok, :noop] -> IO.puts("OPENSTEAD_MIGRATIONS_OK"); _ -> raise "Tenant migrations failed" end`,
    ])
    if (!migration.includes('OPENSTEAD_MIGRATIONS_OK'))
      throw Error('Realtime migrations did not complete.')
    await db`grant usage on schema realtime to postgres`
    await db`grant supabase_realtime_admin to postgres with inherit true,set false`
    await sql`update openstead.projects set realtime_port=${port} where ref=${p.ref}`
    return port
  } finally {
    await db.end()
    await rm(temp, { recursive: true, force: true })
  }
}
