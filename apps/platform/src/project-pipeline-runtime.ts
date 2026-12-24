import { usageRoot } from './project-pipeline-metering.ts'
import { validateWarehouse, warehouseHostMappings } from './project-pipeline-destinations.ts'
import { randomBytes } from 'node:crypto'
import { projectAdmin } from './project-connection-runtime.ts'
import { mkdtemp, mkdir, writeFile, chmod, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:https'
import { request as httpRequest } from 'node:http'
import { HTTPException } from 'hono/http-exception'
import { config } from './config.ts'
import { resolveDrainTarget } from './audit-drain-delivery.ts'
import { docker, openRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'
import {
  ETL_IMAGE,
  destinationKind,
  type DestinationConfig,
  type PipelineConfig,
} from './project-pipeline-config.ts'
export const pipelineContainer = (id: string) => `openstead-etl-${id}`
export async function destinationTarget(destination: DestinationConfig) {
  if (!('clickhouse' in destination)) return null
  const url = new URL(destination.clickhouse.url)
  if (url.username || url.password || url.hash || url.search || !['/', ''].includes(url.pathname))
    throw new HTTPException(400, {
      message:
        'Use a ClickHouse HTTP endpoint without credentials, paths, query strings, or fragments.',
    })
  const local =
    config.NODE_ENV !== 'production' && process.env.OPENSTEAD_ETL_TEST_ENDPOINT === url.origin
  if (local) return { url, address: url.hostname, local }
  if (url.protocol !== 'https:' || (url.port && !['443', '8443'].includes(url.port)))
    throw new HTTPException(400, {
      message: 'Use a public HTTPS ClickHouse endpoint on port 443 or 8443.',
    })
  const resolution = await resolveDrainTarget(`https://${url.hostname}`)
  return { url, address: resolution.address, local: false }
}
export async function validateClickHouse(destination: DestinationConfig) {
  if (!('clickhouse' in destination)) return validateWarehouse(destination)
  const { url, address, local } = (await destinationTarget(destination))!
  const body = 'SELECT 1',
    auth = destination.clickhouse
  const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = (url.protocol === 'https:' ? request : httpRequest)(
      url,
      {
        method: 'POST',
        headers: {
          'X-ClickHouse-User': auth.user,
          'X-ClickHouse-Key': auth.password ?? '',
          'X-ClickHouse-Database': auth.database,
          'Content-Length': Buffer.byteLength(body),
        },
        ...(local ? {} : { lookup: (_host: any, _options: any, cb: any) => cb(null, address, 4) }),
      },
      (res) => {
        let text = ''
        res.on('data', (chunk) => {
          text += chunk
          if (text.length > 65536) {
            req.destroy(new Error('Destination response is too large.'))
          }
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 500, body: text }))
      }
    )
    req.setTimeout(10000, () => req.destroy(new Error('Destination connection timed out.')))
    req.on('error', reject)
    req.end(body)
  })
  if (result.status !== 200 || result.body.trim() !== '1')
    throw new HTTPException(400, {
      message:
        'ClickHouse connection or database access failed. Check the endpoint and credentials.',
    })
}
export async function pipelineState(id: string) {
  const state = await docker(['inspect', '--format', '{{json .State}}', pipelineContainer(id)])
    .then(JSON.parse)
    .catch((error: Error) => {
      if (/No such (object|container)/i.test(error.message)) return null
      throw new HTTPException(503, { message: 'Pipeline runtime status is unavailable.' })
    })
  if (!state) return { name: 'stopped' }
  if (state.Running) return { name: 'started' }
  return { name: state.ExitCode === 0 ? 'stopped' : 'failed' }
}
export async function stopPipelineRuntime(id: string) {
  const state = await pipelineState(id)
  if (state.name === 'started') await docker(['stop', '--time', '20', pipelineContainer(id)])
}
export async function removePipelineRuntime(id: string) {
  await stopPipelineRuntime(id)
  await docker(['rm', pipelineContainer(id)]).catch(() => {})
}
export async function startPipelineRuntime(
  p: RuntimeProject,
  id: string,
  settings: PipelineConfig,
  destination: DestinationConfig
) {
  if ((await pipelineState(id)).name === 'started') return
  const engineImage =
    process.env.OPENSTEAD_ETL_ALL_IMAGE ?? ('clickhouse' in destination ? ETL_IMAGE : undefined)
  if (!engineImage)
    throw new HTTPException(503, { message: 'The full Openstead ETL engine is not configured.' })
  const engines = await docker(['image', 'inspect', engineImage])
    .then(JSON.parse)
    .catch(() => {
      throw new HTTPException(503, {
        message: 'The configured Openstead ETL engine image is not installed.',
      })
    })
  if (
    config.NODE_ENV === 'production' &&
    engines[0]?.Config?.Labels?.['tech.openstead.etl.egress'] !== 'true'
  )
    throw new HTTPException(503, {
      message: 'The configured ETL engine must enable durable usage reporting.',
    })
  const supported =
    engines[0]?.Config?.Labels?.['tech.openstead.etl.destinations']?.split(',') ?? []
  if (!supported.includes(destinationKind(destination)))
    throw new HTTPException(503, {
      message: 'The configured ETL engine does not include this destination connector.',
    })
  await validateClickHouse(destination)
  const hostMappings = await warehouseHostMappings(destination)
  const target = await destinationTarget(destination),
    secret = openRuntimeSecrets(p.runtime_secrets!)
  const directory = await mkdtemp(join(tmpdir(), 'openstead-etl-'))
  const pipeline = Object.fromEntries(
    Object.entries(settings).filter(([, value]) => value !== null)
  )
  const storeRole = `openstead_etl_${id}`,
    storePassword = randomBytes(32).toString('hex')
  const document = {
    destination:
      target?.local && 'clickhouse' in destination && target.url.hostname === '127.0.0.1'
        ? {
            clickhouse: {
              ...destination.clickhouse,
              url: destination.clickhouse.url.replace('127.0.0.1', 'host.docker.internal'),
            },
          }
        : destination,
    pipeline: {
      ...pipeline,
      id,
      run_source_migrations: false,
      pg_connection: {
        host: `openstead-project-${p.ref}-db`,
        port: 5432,
        name: 'postgres',
        username: 'postgres',
        password: secret.password,
        tls: { enabled: false, trusted_root_certs: '' },
      },
    },
    health: { port: 9001 },
  }
  try {
    if (
      'ducklake' in document.destination &&
      config.NODE_ENV !== 'production' &&
      document.destination.ducklake.catalog_url === process.env.OPENSTEAD_ETL_TEST_CATALOG
    ) {
      const d = document.destination.ducklake
      document.destination = {
        ducklake: {
          ...d,
          catalog_url: d.catalog_url!.replace('127.0.0.1', 'host.docker.internal'),
          s3_endpoint: d.s3_endpoint?.replace('127.0.0.1', 'host.docker.internal'),
        },
      }
    }
    if (
      'big_query' in document.destination &&
      document.destination.big_query.connection_pool_size == null
    )
      delete document.destination.big_query.connection_pool_size
    if ('ducklake' in document.destination && document.destination.ducklake.pool_size == null)
      delete document.destination.ducklake.pool_size
    const files = join(directory, 'configuration')
    await mkdir(files, { mode: 0o755 })
    await writeFile(join(files, 'base.json'), JSON.stringify(document), { mode: 0o444 })
    await writeFile(join(files, 'prod.json'), '{}', { mode: 0o444 })
    await writeFile(join(files, 'dev.json'), '{}', { mode: 0o444 })
    await removePipelineRuntime(id)
    const installer = pipelineContainer(id) + '-migrate'
    const migration = {
      pg_connection: {
        ...document.pipeline.pg_connection,
        username: 'openstead_admin',
        password: secret.adminPassword,
      },
    }
    await chmod(join(files, 'base.json'), 0o600)
    await writeFile(join(files, 'base.json'), JSON.stringify(migration))
    await chmod(join(files, 'base.json'), 0o444)
    try {
      await docker([
        'create',
        '--name',
        installer,
        '--label',
        `openstead.pipeline.project=${p.ref}`,
        '--label',
        `openstead.project=${p.ref}`,
        '--network',
        `openstead-project-${p.ref}`,
        '--memory',
        '256m',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '-e',
        'APP_CONFIG_DIR=/app/configuration',
        engineImage,
        'migrate',
      ])
      await docker(['cp', files + '/.', installer + ':/app/configuration'])
      await docker(['start', '--attach', installer])
      const exit = await docker(['inspect', '--format', '{{.State.ExitCode}}', installer])
      if (exit !== '0') throw new HTTPException(502, { message: 'ETL source installation failed.' })
    } finally {
      await docker(['rm', '--force', installer]).catch(() => {})
    }
    const admin = projectAdmin(p)
    try {
      const [exists] = await admin`select 1 from pg_roles where rolname=${storeRole}`
      const [statement] = exists
        ? await admin`select format('alter role %I password %L',${storeRole}::text,${storePassword}::text) as statement`
        : await admin`select format('create role %I nosuperuser nocreatedb nocreaterole noinherit login password %L',${storeRole}::text,${storePassword}::text) as statement`
      await admin.unsafe(statement.statement)
      await admin`grant connect,create on database postgres to ${admin(storeRole)}`
      await admin`grant usage,create on schema etl to ${admin(storeRole)}`
      await admin`grant select,insert,update,delete on all tables in schema etl to ${admin(storeRole)}`
      await admin`grant usage,select,update on all sequences in schema etl to ${admin(storeRole)}`
      await admin`alter schema etl owner to openstead_admin`
      await admin`revoke create on schema etl from public,postgres`
      await admin`grant usage on schema etl to postgres`
      await admin`grant execute on all functions in schema etl to postgres`
      await admin`grant select,insert,update,delete on all tables in schema etl to postgres`
      await admin`grant usage,select,update on all sequences in schema etl to postgres`
      const [role] = await admin`select rolreplication from pg_roles where rolname='postgres'`
      if (!role?.rolreplication) await admin`alter role postgres replication`
    } finally {
      await admin.end()
    }
    Object.assign(document.pipeline, {
      store_pg_connection: {
        ...document.pipeline.pg_connection,
        username: storeRole,
        password: storePassword,
      },
    })
    await chmod(join(files, 'base.json'), 0o600)
    await writeFile(join(files, 'base.json'), JSON.stringify(document))
    await chmod(join(files, 'base.json'), 0o444)
    await mkdir(usageRoot, { recursive: true, mode: 0o700 })
    const journal = join(usageRoot, id + '.jsonl')
    const journalFile = await import('node:fs/promises').then((fs) => fs.open(journal, 'a', 0o600))
    await journalFile.close()
    await chmod(journal, 0o666)
    await docker([
      'create',
      '--name',
      pipelineContainer(id),
      '-v',
      `${journal}:/app/usage.jsonl`,
      '-e',
      'OPENSTEAD_USAGE_JOURNAL=/app/usage.jsonl',
      '--label',
      `openstead.pipeline.project=${p.ref}`,
      '--label',
      `openstead.project=${p.ref}`,
      '-p',
      '127.0.0.1::9001',
      '--network',
      `openstead-project-${p.ref}`,
      '--memory',
      '512m',
      '--cpus',
      '1',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--restart',
      'unless-stopped',
      ...hostMappings,
      ...(target && !target.local
        ? ['--add-host', `${target.url.hostname}:${target.address}`]
        : []),
      '-e',
      'APP_CONFIG_DIR=/app/configuration',
      '-e',
      'APP_ENVIRONMENT=dev',
      '-e',
      'RUST_LOG=info',
      engineImage,
    ])
    await docker(['cp', files + '/.', pipelineContainer(id) + ':/app/configuration'])
    await docker(['start', pipelineContainer(id)])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function removePipelineSourceRuntime(p: RuntimeProject) {
  const containers = (
    await docker(['ps', '-aq', '--filter', `label=openstead.pipeline.project=${p.ref}`])
  )
    .split('\n')
    .filter(Boolean)
  for (const container of containers) await docker(['rm', '--force', container])
  const admin = projectAdmin(p)
  try {
    await admin.begin(async (tx) => {
      const [schema] =
        await tx`select r.rolname as owner from pg_namespace n join pg_roles r on r.oid=n.nspowner where n.nspname='etl'`
      if (schema && schema.owner !== 'openstead_admin')
        throw new HTTPException(409, {
          message:
            'The existing etl schema is not owned by Pipelines. Remove it explicitly before disabling Pipelines.',
        })
      const slots =
        await tx`select slot_name,active from pg_replication_slots where slot_name ~ '^supabase_etl_(apply_[a-f0-9]{24}|table_sync_[a-f0-9]{24}_[0-9]+)$'`
      if (slots.some((slot) => slot.active))
        throw new HTTPException(409, {
          message:
            'A pipeline connection is still active. Wait for it to stop before disabling Pipelines.',
        })
      for (const slot of slots) await tx`select pg_drop_replication_slot(${slot.slot_name})`
      if (schema) await tx`drop schema etl cascade`
      const roles =
        await tx`select rolname from pg_roles where rolname ~ '^openstead_etl_[a-f0-9]{24}$'`
      for (const role of roles) {
        await tx`reassign owned by ${tx(role.rolname)} to openstead_admin`
        await tx`drop owned by ${tx(role.rolname)}`
        await tx`drop role ${tx(role.rolname)}`
      }
    })
  } finally {
    await admin.end()
  }
}
