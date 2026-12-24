import { signingKeySchema } from './project-signing-key-schema.ts'
import { projectKeySchema } from './project-api-key-schema.ts'
import {
  initializeProjectIntegrations,
  postgresPreloadArguments,
} from './project-integrations-runtime.ts'
import { stopAuthLogCollector } from './project-auth-log-collector.ts'
import { purgeAuthLogStore } from './project-auth-log-store.ts'
import { authConfigSchema } from './project-auth-config.ts'
import { UPGRADE_IMAGE, UPGRADE_BLOCK_IMAGE } from './project-upgrade-catalog.ts'
import { haEnabled, HA_IMAGE, HA_MEMORY } from './project-ha.ts'
import { removeProjectReplicas } from './project-replica-runtime.ts'
import { allocateProjectDisk, BLOCK_IMAGE, deleteProjectDisk } from './project-block-storage.ts'
import { COMPUTE_SIZES, sizeSchema } from './project-compute-catalog.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import postgres from 'postgres'
import { z } from 'zod'
import { AUTO_RLS_SQL } from './project-security-sql.ts'
import { config } from './config.ts'
import { sql } from './database.ts'
const exec = promisify(execFile)
export const runtimeSettings = z
  .object({
    OPENSTEAD_PROJECT_PROVISIONER: z.enum(['disabled', 'docker']).default('disabled'),
    OPENSTEAD_DOCKER_CONTEXT: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .default('default'),
    OPENSTEAD_POSTGRES_IMAGE: z
      .string()
      .regex(/^[a-zA-Z0-9._/@:-]+$/)
      .default('openstead/project-postgres:17-integrations'),
    OPENSTEAD_PROJECT_CAPACITY: z.coerce.number().int().min(1).max(20).default(2),
  })
  .parse(process.env)
if (config.NODE_ENV === 'production' && runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER === 'docker')
  throw Error('The development Docker provisioner cannot be used in production.')
const key = createHash('sha256')
  .update('openstead-project-runtime\0' + config.AUTH_JWT_SECRET)
  .digest()
const secretsSchema = z.object({
  apiKeys: z.array(projectKeySchema).default([]),
  signingKeys: z.array(signingKeySchema).default([]),
  legacyApiKeysEnabled: z.boolean().default(true),
  password: z.string(),
  edgeSecrets: z.record(z.string()).default({}),
  edgeSecretUpdatedAt: z.record(z.string()).default({}),
  authConfig: authConfigSchema.optional(),
  replicationPassword: z.string().optional(),
  adminPassword: z.string(),
  vaultRootKey: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  authenticatorPassword: z.string(),
  jwtSecret: z.string(),
  authSigningKey: z.record(z.string()).optional(),
  initialSql: z.string(),
  autoRls: z.boolean().default(false),
  dataApi: z.boolean(),
  revokeDefaults: z.boolean(),
})
export type RuntimeSecrets = z.infer<typeof secretsSchema>
export function projectVaultKey(secret: RuntimeSecrets) {
  return (
    secret.vaultRootKey ??
    createHash('sha256')
      .update('openstead-vault-v1\0' + secret.adminPassword)
      .digest('hex')
  )
}
export function sealRuntimeSecrets(value: z.input<typeof secretsSchema>) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv),
    body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
}
export function openRuntimeSecrets(value: string) {
  const bytes = Buffer.from(value, 'base64'),
    decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAuthTag(bytes.subarray(12, 28))
  return secretsSchema.parse(
    JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString())
  )
}
export type RuntimeProject = {
  parent_project_ref?: string | null
  postgres_version?: string
  ref: string
  organization_id: number
  name: string
  status: string
  region: string
  updated_at?: Date
  created_at: Date
  id: number
  runtime_secrets: string | null
  db_port: number | null
  rest_port: number | null
  storage_advanced?: boolean
  realtime_config?: Record<string, unknown>
  realtime_port?: number | null
  edge_port?: number | null
  storage_admin_port?: number | null
  storage_port?: number | null
  auth_port: number | null
  initialization_error: string | null
  paused_at?: Date | null
  high_availability?: boolean
  ha_admin_port?: number | null
  compute_size?: string
  provisioning_step: string
}
export async function docker(args: string[]) {
  return (
    await exec('docker', ['--context', runtimeSettings.OPENSTEAD_DOCKER_CONTEXT, ...args], {
      timeout: 30000,
      maxBuffer: 128 * 1024,
    })
  ).stdout.trim()
}
const safeRef = (ref: string) =>
  z
    .string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
const names = (ref: string) => ({
  network: `openstead-project-${safeRef(ref)}`,
  volume: `openstead-project-${ref}-data`,
  db: `openstead-project-${ref}-db`,
  rest: `openstead-project-${ref}-rest`,
  auth: `openstead-project-${ref}-auth`,
})
export async function removeProjectRuntime(ref: string) {
  const n = names(ref)
  const pipelines = (
    await docker(['ps', '-aq', '--filter', `label=openstead.pipeline.project=${ref}`])
  )
    .split('\n')
    .filter(Boolean)
  for (const pipeline of pipelines) await docker(['rm', '--force', pipeline])
  await (await import('./standalone-compute-runtime.ts')).removeProjectCompute(ref)
  await stopAuthLogCollector(ref)
  await sql`update openstead.projects set ha_admin_port=null where ref=${ref}`
  const [parent] = await sql<RuntimeProject[]>`select * from openstead.projects where ref=${ref}`
  if (parent) await removeProjectReplicas(parent)
  const containers = (await docker(['container', 'ls', '-a', '--format', '{{.Names}}'])).split('\n')
  const deployments = containers.filter((name) => name.startsWith(`openstead-project-${ref}-edge-`))
  for (const name of [
    ...deployments,
    `openstead-project-${ref}-realtime`,
    `openstead-project-${ref}-analytics-adapter`,
    `openstead-project-${ref}-analytics-catalog`,
    `openstead-project-${ref}-analytics-objects`,
    `openstead-project-${ref}-storage`,
    `openstead-project-${ref}-storage-control`,
    `openstead-project-${ref}-imgproxy`,
    `openstead-project-${ref}-pooler`,
    n.auth,
    n.rest,
    n.db,
  ])
    if (containers.includes(name)) await docker(['rm', '--force', '-v', name])
  const edge = await import('./project-edge-runtime.ts')
  await rm(join(edge.edgeRoot, ref), { recursive: true, force: true })
  await (await import('./project-upgrade-worker.ts')).removeUpgradeArtifacts(ref)
  await (await import('./project-pitr-storage.ts')).removePitrArtifacts(ref)
  await (await import('./project-backup-storage.ts')).removeProjectBackupArtifacts(ref)
  const volumes = (await docker(['volume', 'ls', '--format', '{{.Name}}'])).split('\n')
  await deleteProjectDisk(ref)
  if (volumes.includes(`openstead-project-${ref}-storage-data`))
    await docker(['volume', 'rm', `openstead-project-${ref}-storage-data`])
  if (volumes.includes(`openstead-project-${ref}-storage-control-data`))
    await docker(['volume', 'rm', `openstead-project-${ref}-storage-control-data`])
  for (const volume of [
    `openstead-project-${ref}-analytics-objects-data`,
    `openstead-project-${ref}-analytics-catalog-data`,
  ])
    if (volumes.includes(volume)) await docker(['volume', 'rm', volume])
  if (volumes.includes(n.volume)) await docker(['volume', 'rm', n.volume])
  if (volumes.includes(`openstead-project-${ref}-pooler-config`))
    await docker(['volume', 'rm', `openstead-project-${ref}-pooler-config`])
  const networks = (await docker(['network', 'ls', '--format', '{{.Name}}'])).split('\n')
  if (networks.includes(n.network)) await docker(['network', 'rm', n.network])
  await sql`delete from openstead.project_connections where project_ref=${ref}`
  purgeAuthLogStore(ref)
  await (await import('./project-service-logs.ts')).purgeServiceLogs(ref)
}
async function portFor(name: string, port: number) {
  const output = await docker(['port', name, `${port}/tcp`])
  return z.coerce.number().int().min(1024).max(65535).parse(output.split(':').at(-1))
}
export async function runtimePorts(ref: string) {
  const n = names(ref)
  return { dbPort: await portFor(n.db, 5432), restPort: await portFor(n.rest, 3000) }
}
async function exists(kind: string, name: string) {
  try {
    await docker([kind, 'inspect', name])
    return true
  } catch {
    return false
  }
}
async function step(ref: string, value: string) {
  await sql`update openstead.projects set provisioning_step=${value},updated_at=now() where ref=${ref}`
}
async function initialize(project: RuntimeProject) {
  const secret = openRuntimeSecrets(z.string().parse(project.runtime_secrets)),
    n = names(project.ref)
  const temp = await mkdtemp(join(tmpdir(), 'openstead-provision-'))
  try {
    await step(project.ref, 'Allocating isolated database')
    if (!(await exists('network', n.network)))
      await docker([
        'network',
        'create',
        '--opt',
        'com.docker.network.bridge.enable_ip_masquerade=false',
        '--label',
        'openstead.managed=project',
        n.network,
      ])
    if (!(await exists('volume', n.volume)))
      await docker(['volume', 'create', '--label', 'openstead.managed=project', n.volume])
    const isHa = project.high_availability === true
    const blockDisk = !isHa && (await allocateProjectDisk(project.ref))
    const dbEnv = join(temp, 'database.env')
    await writeFile(
      dbEnv,
      `POSTGRES_DB=postgres\nPOSTGRES_USER=openstead_admin\nPOSTGRES_PASSWORD=${secret.adminPassword}\nOPENSTEAD_VAULT_ROOT_KEY=${projectVaultKey(secret)}\nPGDATA=/var/lib/postgresql/data/pgdata\nOPENSTEAD_PGDATA=/var/lib/postgresql/data/pgdata\n`,
      { mode: 0o600 }
    )
    if (isHa && !haEnabled) throw Error('The Multigres adapter is disabled.')
    if (isHa && !(await exists('container', n.db))) {
      await docker([
        'run',
        '-d',
        '--name',
        n.db,
        '--label',
        `openstead.project=${project.ref}`,
        '--network',
        n.network,
        '--memory',
        String(HA_MEMORY),
        '--cpus',
        '2',
        '--pids-limit',
        '512',
        '--init',
        '--restart',
        'unless-stopped',
        '--env-file',
        dbEnv,
        '-e',
        'MULTIGRES_NUM_CELLS=3',
        '-e',
        'MULTIGRES_GATEWAY_PG_PORT=5432',
        '-e',
        'MULTIGRES_PG_MAX_CONNECTIONS=40',
        '-e',
        'MULTIGRES_PG_EXTRA_CONF=shared_buffers = 64MB',
        '-v',
        `${n.volume}:/multigres/cluster`,
        '-p',
        '127.0.0.1::5432',
        '-p',
        '127.0.0.1::15000',
        HA_IMAGE,
      ])
    }
    if (!isHa && !(await exists('container', n.db)))
      await docker([
        'run',
        '-d',
        '--name',
        n.db,
        '--label',
        `openstead.project=${project.ref}`,
        '--network',
        n.network,
        '--memory',
        String(COMPUTE_SIZES[sizeSchema.parse(project.compute_size ?? 'nano')].memory),
        '--cpus',
        String(COMPUTE_SIZES[sizeSchema.parse(project.compute_size ?? 'nano')].cpus),
        '--pids-limit',
        '128',
        '--restart',
        'unless-stopped',
        ...(blockDisk ? ['--privileged'] : ['--security-opt', 'no-new-privileges']),
        '--env-file',
        dbEnv,
        '-v',
        `${n.volume}:${blockDisk ? '/openstead-disk' : '/var/lib/postgresql/data'}`,
        '-p',
        '127.0.0.1::5432',
        project.postgres_version === '18'
          ? blockDisk
            ? UPGRADE_BLOCK_IMAGE
            : UPGRADE_IMAGE
          : blockDisk
            ? BLOCK_IMAGE
            : runtimeSettings.OPENSTEAD_POSTGRES_IMAGE,
        '-c',
        'wal_level=logical',
        ...postgresPreloadArguments(
          project.postgres_version === '18'
            ? UPGRADE_IMAGE
            : runtimeSettings.OPENSTEAD_POSTGRES_IMAGE
        ),
        '-c',
        'max_replication_slots=10',
        '-c',
        'max_wal_senders=10',
        '-c',
        'max_connections=40',
        '-c',
        'shared_buffers=64MB',
      ])
    await docker(['start', n.db])
    const dbPort = await portFor(n.db, 5432)
    const adminPort = isHa ? await portFor(n.db, 15000) : null
    await sql`update openstead.projects set db_port=${dbPort},ha_admin_port=${adminPort} where ref=${project.ref}`
    const admin = postgres({
      host: '127.0.0.1',
      port: dbPort,
      username: 'openstead_admin',
      password: secret.adminPassword,
      database: 'postgres',
      max: 1,
      connect_timeout: 2,
      connection: { statement_timeout: 15000 },
    })
    try {
      let ready = false
      const deadline = Date.now() + (isHa ? 180000 : 45000)
      while (!ready && Date.now() < deadline) {
        try {
          await admin`select 1`
          ready = true
        } catch {
          await new Promise((r) => setTimeout(r, 500))
        }
      }
      if (!ready) throw Error('The database did not become ready within the provisioning deadline.')
      await step(project.ref, 'Initializing database roles and security')
      await admin.begin(async (tx) => {
        const roles = ['postgres', 'anon', 'authenticated', 'service_role', 'authenticator']
        for (const role of roles) {
          const [present] = await tx`select 1 from pg_roles where rolname=${role}`
          if (!present) await tx`create role ${tx(role)}`
        }
        const [customerRole] =
          await tx`select format('alter role postgres login nosuperuser nocreatedb createrole noinherit password %L',${secret.password}::text) as statement`
        await tx.unsafe(customerRole.statement)
        const [authRole] =
          await tx`select format('alter role authenticator login nosuperuser nocreatedb nocreaterole noinherit password %L',${secret.authenticatorPassword}::text) as statement`
        await tx.unsafe(authRole.statement)
        await tx`alter role anon nologin nosuperuser nocreatedb nocreaterole`
        await tx`alter role authenticated nologin nosuperuser nocreatedb nocreaterole`
        await tx`alter role service_role nologin nosuperuser nocreatedb nocreaterole bypassrls`
        await tx`grant anon,authenticated,service_role to authenticator`
        await tx`grant anon,authenticated,service_role to postgres`
        await tx`alter database postgres owner to postgres`
        await tx`alter schema public owner to postgres`
        await tx`revoke all on database postgres from public`
        await tx`grant connect on database postgres to postgres,authenticator,anon,authenticated,service_role`
        await tx`grant usage on schema public to anon,authenticated,service_role`
        if (!secret.revokeDefaults && secret.dataApi) {
          await tx`alter default privileges for role postgres in schema public grant select,insert,update,delete on tables to anon,authenticated,service_role`
          await tx`alter default privileges for role postgres in schema public grant usage,select on sequences to anon,authenticated,service_role`
          await tx`alter default privileges for role postgres in schema public grant execute on functions to anon,authenticated,service_role`
        }
      })
      const [graphql] = await admin`select 1 from pg_available_extensions where name='pg_graphql'`
      if (graphql) {
        await admin`create extension if not exists pg_graphql`
        await admin`grant usage on schema graphql to postgres,anon,authenticated,service_role`
        await admin`grant execute on all functions in schema graphql to postgres,anon,authenticated,service_role`
      }
      await initializeProjectIntegrations(admin)
      if (secret.autoRls) await admin.unsafe(AUTO_RLS_SQL)
      const [{ initialized }] = await sql<
        { initialized: boolean }[]
      >`select initial_sql_applied as initialized from openstead.projects where ref=${project.ref}`
      if (!initialized) {
        await step(project.ref, 'Applying requested database initialization')
        const customer = postgres({
          host: '127.0.0.1',
          port: dbPort,
          username: 'postgres',
          password: secret.password,
          database: 'postgres',
          max: 1,
          connect_timeout: 3,
          connection: { statement_timeout: 15000, lock_timeout: 5000 },
        })
        try {
          await customer.begin(async (tx) => {
            await tx`create schema if not exists openstead_internal`
            await tx`create table if not exists openstead_internal.provisioning_state(id boolean primary key default true check(id))`
            const applied = await tx`select id from openstead_internal.provisioning_state`
            if (!applied.length) {
              if (secret.initialSql.trim()) await tx.unsafe(secret.initialSql)
              await tx`insert into openstead_internal.provisioning_state(id) values(true)`
            }
          })
        } finally {
          await customer.end()
        }
        await sql`update openstead.projects set initial_sql_applied=true where ref=${project.ref}`
      }
    } finally {
      await admin.end()
    }
    await step(project.ref, 'Starting Data API')
    const restEnv = join(temp, 'data-api.env')
    await writeFile(
      restEnv,
      `PGRST_DB_URI=postgresql://authenticator:${secret.authenticatorPassword}@${n.db}:5432/postgres\nPGRST_DB_SCHEMAS=${secret.dataApi ? 'public' : 'unexposed'}\nPGRST_DB_EXTRA_SEARCH_PATH=public\nPGRST_DB_MAX_ROWS=1000\nPGRST_DB_POOL=10\nPGRST_DB_ANON_ROLE=anon\nPGRST_JWT_SECRET=${secret.jwtSecret}\nPGRST_SERVER_PORT=3000\n`,
      { mode: 0o600 }
    )
    if (!secret.dataApi) {
      const admin = postgres({
        host: '127.0.0.1',
        port: dbPort,
        username: 'openstead_admin',
        password: secret.adminPassword,
        database: 'postgres',
        max: 1,
      })
      try {
        await admin`create schema if not exists unexposed`
        await admin`grant usage on schema unexposed to anon,authenticated,service_role`
      } finally {
        await admin.end()
      }
    }
    if (!(await exists('container', n.rest)))
      await docker([
        'run',
        '-d',
        '--name',
        n.rest,
        '--label',
        `openstead.project=${project.ref}`,
        '--network',
        n.network,
        '--memory',
        '128m',
        '--cpus',
        '0.25',
        '--pids-limit',
        '64',
        '--restart',
        'unless-stopped',
        '--cap-drop',
        'ALL',
        ...(blockDisk ? ['--privileged'] : ['--security-opt', 'no-new-privileges']),
        '--env-file',
        restEnv,
        '-p',
        '127.0.0.1::3000',
        'postgrest/postgrest:v13.0.7',
      ])
    await docker(['start', n.rest])
    const restPort = await portFor(n.rest, 3000)
    let healthy = false
    for (let i = 0; i < 30 && !healthy; i++) {
      try {
        const response = await fetch(`http://127.0.0.1:${restPort}/`, {
          signal: AbortSignal.timeout(1000),
        })
        healthy = response.ok
      } catch {}
      if (!healthy) await new Promise((r) => setTimeout(r, 500))
    }
    if (!healthy) throw Error('The Data API did not become ready within the provisioning deadline.')
    await step(project.ref, 'Starting Auth API')
    const { ensureProjectAuth } = await import('./project-auth-runtime.ts')
    const authPort = await ensureProjectAuth({ ...project, db_port: dbPort })
    await step(project.ref, 'Starting Storage API')
    await (
      await import('./project-storage-runtime.ts')
    ).ensureProjectStorage({ ...project, db_port: dbPort })
    await step(project.ref, 'Starting Realtime API')
    await (
      await import('./project-engine-lifecycle.ts')
    ).restoreProjectEngines({ ...project, db_port: dbPort }, true)
    if (!isHa)
      await (
        await import('./project-connection-runtime.ts')
      ).ensureConnections({ ...project, db_port: dbPort })
    await sql.begin(async (tx) => {
      await tx`update openstead.projects set status=case when exists(select 1 from openstead.project_backup_restores r where r.target_ref=${project.ref} and r.status='pending') then 'RESTORING' else 'ACTIVE_HEALTHY' end,rest_port=${restPort},auth_port=${authPort},updated_at=now(),provisioning_step='Ready',initialization_error=null where ref=${project.ref}`
      await tx`insert into openstead.webhook_events(id,source_key,organization_id,project_ref,type,payload)
     values(gen_random_uuid(),${'project-created:' + project.ref},${project.organization_id},${project.ref},'v1.project.created',jsonb_build_object('project_ref',${project.ref}::text,'organization_slug',(select slug from openstead.organizations where id=${project.organization_id}))) on conflict(source_key) do nothing`
    })
  } finally {
    await rm(temp, { recursive: true })
  }
}
let running = false
export async function runProjectProvisioning() {
  if (running || runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker') return
  running = true
  const reserved = await sql.reserve()
  let ownsLock = false
  try {
    const [{ locked }] = await reserved`select pg_try_advisory_lock(714015) as locked`
    if (!locked) return
    ownsLock = true
    const pending = await sql<
      RuntimeProject[]
    >`select * from openstead.projects where status='COMING_UP' order by created_at limit 1`
    for (const p of pending) {
      try {
        await initialize(p)
      } catch (error) {
        const [failure] =
          await sql`select provisioning_step from openstead.projects where ref=${p.ref}`
        console.error(
          'Provisioning stage failed',
          p.ref,
          failure?.provisioning_step,
          error instanceof Error ? error.name : 'UnknownError'
        )
        await removeProjectRuntime(p.ref)
        await sql`update openstead.projects set status='INIT_FAILED',provisioning_step='Initialization failed',initialization_error='Project initialization failed. Check the supplied SQL and runtime capacity, then create the project again.',runtime_secrets=null,db_port=null,rest_port=null,updated_at=now() where ref=${p.ref}`
        console.error(
          'Project initialization failed',
          p.ref,
          error instanceof Error ? error.name : 'UnknownError',
          error instanceof Error
            ? error.stack
                ?.split('\n')
                .slice(1, 4)
                .map((line) => line.trim())
                .join(' | ')
            : ''
        )
      }
    }
  } finally {
    if (ownsLock) await reserved`select pg_advisory_unlock(714015)`
    reserved.release()
    running = false
  }
}
