import { fileURLToPath } from 'node:url'
import { STORAGE_IMAGE, validateStorageImage } from './project-storage-source.ts'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import postgres from 'postgres'
import { docker, openRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'

export async function ensureAdvancedStorage(p: RuntimeProject, temp: string, names: string[]) {
  if (!/^[a-f0-9]{20}$/.test(p.ref) || !p.db_port || !p.runtime_secrets)
    throw Error('Project database is unavailable.')
  const base = `openstead-project-${p.ref}`,
    secrets = openRuntimeSecrets(p.runtime_secrets)
  const db = postgres({
    host: '127.0.0.1',
    port: p.db_port,
    username: 'openstead_admin',
    password: secrets.adminPassword,
    database: 'postgres',
    max: 1,
    connect_timeout: 5,
  })
  let vectors = false
  try {
    const [available] = await db`select 1 from pg_available_extensions where name='vector'`
    vectors = Boolean(available)
    if (vectors) await db`create extension if not exists vector schema public`
    const [wrappers] = await db`select 1 from pg_available_extensions where name='wrappers'`
    if (wrappers) {
      await db`create extension if not exists supabase_vault cascade`
      await db`create extension if not exists wrappers schema public`
      await db`grant select,insert,update,delete on public.wrappers_fdw_stats to postgres`
      await db`grant usage on schema vault to postgres`
      await db`grant select,insert,update,delete on all tables in schema vault to postgres`
      await db`grant execute on all functions in schema vault to postgres`
      for (const [wrapper, handler, validator] of [
        ['iceberg_wrapper', 'iceberg_fdw_handler', 'iceberg_fdw_validator'],
        ['s3_vectors_wrapper', 's3_vectors_fdw_handler', 's3_vectors_fdw_validator'],
      ]) {
        const [exists] = await db`select 1 from pg_foreign_data_wrapper where fdwname=${wrapper}`
        if (!exists)
          await db`create foreign data wrapper ${db(wrapper)} handler ${db(handler)} validator ${db(validator)}`
        await db`grant usage on foreign data wrapper ${db(wrapper)} to postgres`
      }
    }
    await db`create schema if not exists storage_vectors authorization supabase_storage_admin`
    await db`grant usage on schema public to supabase_storage_admin`
  } finally {
    await db.end()
  }
  const object = base + '-analytics-objects',
    catalog = base + '-analytics-catalog',
    volume = object + '-data'
  const common = [
    '--label',
    `openstead.project=${p.ref}`,
    '--network',
    base,
    '--restart',
    'unless-stopped',
    '--pids-limit',
    '256',
    '--security-opt',
    'no-new-privileges',
    '--log-opt',
    'max-size=10m',
    '--log-opt',
    'max-file=3',
  ]
  await docker(['volume', 'create', volume])
  await writeFile(
    join(temp, 'analytics-objects.env'),
    `RUSTFS_ACCESS_KEY=openstead\nRUSTFS_SECRET_KEY=${secrets.adminPassword}\nRUSTFS_ADDRESS=:9000\nRUSTFS_CONSOLE_ENABLE=false\n`,
    { mode: 0o600 }
  )
  if (!names.includes(object))
    await docker([
      'run',
      '-d',
      '--name',
      object,
      ...common,
      '--memory',
      '256m',
      '--cpus',
      '0.5',
      '--env-file',
      join(temp, 'analytics-objects.env'),
      '-v',
      `${volume}:/data`,
      'rustfs/rustfs:1.0.0',
    ])
  else await docker(['start', object])
  let ready = false
  for (let i = 0; i < 80 && !ready; i++) {
    try {
      await docker(['exec', object, 'curl', '-fsS', 'http://127.0.0.1:9000/health/ready'])
      ready = true
    } catch {}
    if (!ready) await new Promise((r) => setTimeout(r, 500))
  }
  if (!ready) throw Error('Analytics object storage did not become ready.')
  const bucket = await docker([
    'exec',
    object,
    'curl',
    '-sS',
    '-o',
    '/dev/null',
    '-w',
    '%{http_code}',
    '--aws-sigv4',
    'aws:amz:us-east-1:s3',
    '-u',
    `openstead:${secrets.adminPassword}`,
    '-X',
    'PUT',
    'http://127.0.0.1:9000/warehouse--table-s3',
  ])
  if (!['200', '409'].includes(bucket)) throw Error('Analytics warehouse initialization failed.')
  await writeFile(
    join(temp, 'analytics-catalog.env'),
    `AWS_ACCESS_KEY_ID=openstead\nAWS_SECRET_ACCESS_KEY=${secrets.adminPassword}\nAWS_REGION=us-east-1\nCATALOG_WAREHOUSE=s3://warehouse--table-s3/\nCATALOG_IO__IMPL=org.apache.iceberg.aws.s3.S3FileIO\nCATALOG_S3_ENDPOINT=http://${object}:9000\nCATALOG_S3_PATH__STYLE__ACCESS=true\nCATALOG_URI=jdbc:sqlite:/catalog/catalog.db\nJAVA_TOOL_OPTIONS=-Xmx384m\n`,
    { mode: 0o600 }
  )
  await docker(['volume', 'create', catalog + '-data'])
  await docker([
    'run',
    '--rm',
    '--user',
    '0',
    '--network',
    'none',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'CHOWN',
    '--entrypoint',
    'chown',
    '-v',
    `${catalog}-data:/catalog`,
    'postgres:17-alpine',
    '1000:1000',
    '/catalog',
  ])
  if (!names.includes(catalog))
    await docker([
      'run',
      '-d',
      '--name',
      catalog,
      ...common,
      '--memory',
      '512m',
      '--cpus',
      '0.5',
      '--env-file',
      join(temp, 'analytics-catalog.env'),
      '-v',
      `${catalog}-data:/catalog`,
      'apache/iceberg-rest-fixture:1.10.1',
    ])
  else await docker(['start', catalog])
  ready = false
  for (let i = 0; i < 100 && !ready; i++) {
    try {
      await docker(['exec', object, 'curl', '-fsS', `http://${catalog}:8181/v1/config`])
      ready = true
    } catch {}
    if (!ready) await new Promise((r) => setTimeout(r, 500))
  }
  if (!ready) throw Error('Analytics catalog did not become ready.')
  const adapter = base + '-analytics-adapter'
  if (!names.includes(adapter)) {
    const image = validateStorageImage(
      JSON.parse(await docker(['image', 'inspect', STORAGE_IMAGE]))
    )
    await docker([
      'run',
      '-d',
      '--name',
      adapter,
      ...common,
      '--memory',
      '64m',
      '--cpus',
      '0.25',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--entrypoint',
      'node',
      '-e',
      `CATALOG_HOST=${catalog}`,
      '-v',
      `${fileURLToPath(new URL('../runtime/iceberg-adapter.ts', import.meta.url))}:/adapter.ts:ro`,
      image,
      '/adapter.ts',
    ])
  } else await docker(['start', adapter])
  return {
    VECTOR_ENABLED: String(vectors),
    VECTOR_BUCKET_PROVIDER: 'pgvector',
    VECTOR_STORE_MIGRATIONS_ENABLED: String(vectors),
    ICEBERG_ENABLED: 'true',
    ICEBERG_BUCKET_DETECTION_MODE: 'FULL_PATH',
    ICEBERG_SHARDS: 'warehouse--table-s3',
    ICEBERG_WAREHOUSE: 'warehouse--table-s3',
    ICEBERG_CATALOG_URL: `http://${adapter}:8182/v1`,
    ICEBERG_CATALOG_AUTH_TYPE: 'token',
    ICEBERG_CATALOG_AUTH_TOKEN: secrets.adminPassword,
    STORAGE_S3_ENDPOINT: `http://${object}:9000`,
    STORAGE_S3_FORCE_PATH_STYLE: 'true',
    STORAGE_S3_REGION: p.region,
    AWS_ACCESS_KEY_ID: 'openstead',
    AWS_SECRET_ACCESS_KEY: secrets.adminPassword,
  }
}
