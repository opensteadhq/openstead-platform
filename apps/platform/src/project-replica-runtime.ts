import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import postgres from 'postgres'
import { z } from 'zod'
import { sql } from './database.ts'
import {
  docker,
  openRuntimeSecrets,
  sealRuntimeSecrets,
  type RuntimeProject,
} from './project-runtime.ts'
import {
  allocateOwnedFilesystem,
  BLOCK_IMAGE,
  diskNames,
  localVolume,
} from './project-block-storage.ts'
import { COMPUTE_SIZES, sizeSchema } from './project-compute-catalog.ts'
export type Replica = {
  identifier: string
  project_ref: string
  status: string
  operation: string | null
  disk_size: number
  volume_id: string | null
  db_port: number | null
  rest_port: number | null
  error: string | null
  created_at: Date
  region: string
  actor_id: string | null
}
export function replicaAdmin(p: RuntimeProject) {
  if (!p.runtime_secrets || !p.db_port) throw Error('Primary database is unavailable.')
  return postgres({
    host: '127.0.0.1',
    port: p.db_port,
    username: 'openstead_admin',
    password: openRuntimeSecrets(p.runtime_secrets).adminPassword,
    database: 'postgres',
    max: 1,
    connect_timeout: 3,
    connection: { statement_timeout: 5000 },
  })
}
export async function replicaPorts(id: string) {
  const n = diskNames(id)
  const port = async (name: string, p: number) =>
    z.coerce
      .number()
      .int()
      .min(1024)
      .max(65535)
      .parse((await docker(['port', name, p + '/tcp'])).split(':').at(-1))
  return {
    dbPort: await port(n.db, 5432),
    restPort: await port(n.db.replace(/-db$/, '-rest'), 3000),
  }
}
export async function listReplicaRecords(ref: string) {
  return sql<
    Replica[]
  >`select * from openstead.project_replicas where project_ref=${ref} and status<>'REMOVED' order by created_at`
}
export async function ownedReplicaContainers(ref: string) {
  const records = await listReplicaRecords(ref)
  return records
    .filter((r) => !['INIT_READ_REPLICA_FAILED', 'GOING_DOWN'].includes(r.status))
    .flatMap((r) => [
      diskNames(r.identifier).db,
      diskNames(r.identifier).db.replace(/-db$/, '-rest'),
    ])
}
export async function dropReplicaSlot(p: RuntimeProject, id: string) {
  diskNames(id)
  if (!p.db_port || !['ACTIVE_HEALTHY', 'RESIZING', 'RESTARTING', 'GOING_DOWN'].includes(p.status))
    return
  const db = replicaAdmin(p)
  try {
    await db`select pg_drop_replication_slot(slot_name) from pg_replication_slots where slot_name=${'osr_' + id} and not active`
  } finally {
    await db.end()
  }
}
export async function removeReplicaRuntime(r: Replica, p: RuntimeProject, parentDeleting = false) {
  const n = diskNames(r.identifier),
    names = [n.db + '-backup', n.db.replace(/-db$/, '-rest'), n.db]
  const existing = (await docker(['ps', '-a', '--format', '{{.Names}}'])).split('\n')
  for (const name of names) if (existing.includes(name)) await docker(['rm', '-f', '-v', name])
  if (!parentDeleting) await dropReplicaSlot(p, r.identifier)
  if (r.volume_id) await localVolume('DeleteVolume', { VolumeId: r.volume_id })
  const volumes = (await docker(['volume', 'ls', '--format', '{{.Name}}'])).split('\n')
  if (volumes.includes(n.volume)) await docker(['volume', 'rm', n.volume])
}
export async function removeProjectReplicas(p: RuntimeProject) {
  for (const r of await listReplicaRecords(p.ref)) await removeReplicaRuntime(r, p, true)
  await sql`update openstead.project_replicas set status='REMOVED',operation=null,db_port=null,rest_port=null,volume_id=null where project_ref=${p.ref}`
}
export async function prepareReplication(p: RuntimeProject) {
  const secret = openRuntimeSecrets(z.string().parse(p.runtime_secrets))
  if (!secret.replicationPassword) {
    secret.replicationPassword = randomBytes(24).toString('hex')
    await sql`update openstead.projects set runtime_secrets=${sealRuntimeSecrets(secret)} where ref=${p.ref}`
  }
  const db = replicaAdmin(p)
  try {
    const [exists] = await db`select 1 from pg_roles where rolname='openstead_replicator'`
    if (!exists)
      await db`create role openstead_replicator login replication nosuperuser nocreatedb nocreaterole`
    const [statement] =
      await db`select format('alter role openstead_replicator password %L',${secret.replicationPassword}::text) as value`
    await db.unsafe(statement.value)
    await db`alter system set max_slot_wal_keep_size='128MB'`
    const subnet = z
      .string()
      .regex(/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/)
      .parse(
        await docker([
          'network',
          'inspect',
          'openstead-project-' + p.ref,
          '--format',
          '{{(index .IPAM.Config 0).Subnet}}',
        ])
      )
    await docker([
      'exec',
      diskNames(p.ref).db,
      'bash',
      '-euc',
      'file=/var/lib/postgresql/data/pgdata/pg_hba.conf; grep -Fxq -- "$1" "$file" || printf "%s\\n" "$1" >> "$file"',
      '_',
      `host replication openstead_replicator ${subnet} scram-sha-256`,
    ])
    await db`select pg_reload_conf()`
  } finally {
    await db.end()
  }
  return secret
}
export async function startReplica(r: Replica, p: RuntimeProject) {
  const n = diskNames(r.identifier),
    rest = n.db.replace(/-db$/, '-rest'),
    compute = COMPUTE_SIZES[sizeSchema.parse(p.compute_size)],
    secret = await prepareReplication(p)
  if (!r.volume_id) {
    const xml = await localVolume('CreateVolume', {
      AvailabilityZone: 'us-east-1a',
      Size: String(r.disk_size),
      VolumeType: 'gp3',
      ClientToken: 'openstead-replica-' + r.identifier,
      'TagSpecification.1.ResourceType': 'volume',
      'TagSpecification.1.Tag.1.Key': 'openstead.replica',
      'TagSpecification.1.Tag.1.Value': r.identifier,
    })
    r.volume_id = z
      .string()
      .regex(/^vol-[a-f0-9]+$/)
      .parse(xml?.match(/<volumeId>([^<]+)<\/volumeId>/)?.[1])
    await sql`update openstead.project_replicas set volume_id=${r.volume_id} where identifier=${r.identifier}`
  }
  await allocateOwnedFilesystem(r.identifier, r.disk_size)
  const temp = await mkdtemp(join(tmpdir(), 'openstead-replica-'))
  try {
    const env = join(temp, 'runtime.env')
    await writeFile(
      env,
      `PGPASSWORD=${secret.replicationPassword}\nPOSTGRES_USER=openstead_admin\nPOSTGRES_PASSWORD=${secret.adminPassword}\n`,
      { mode: 0o600 }
    )
    let names = (await docker(['ps', '-a', '--format', '{{.Names}}'])).split('\n')
    if (!names.includes(n.db)) {
      if (names.includes(n.db + '-backup')) await docker(['rm', '-f', '-v', n.db + '-backup'])
      let backupComplete = false
      try {
        await docker([
          'run',
          '--rm',
          '--network',
          'none',
          '--entrypoint',
          'test',
          '-v',
          n.volume + ':/disk',
          p.postgres_version === '18' ? 'openstead-local-block-postgres:18' : BLOCK_IMAGE,
          '-f',
          '/disk/basebackup-complete',
        ])
        backupComplete = true
      } catch {}
      if (!backupComplete) await dropReplicaSlot(p, r.identifier)
      await docker([
        'run',
        '--rm',
        '--name',
        n.db + '-backup',
        '--privileged',
        '--network',
        'openstead-project-' + p.ref,
        '--memory',
        String(compute.memory),
        '--cpus',
        String(compute.cpus),
        '--pids-limit',
        '128',
        '--env-file',
        env,
        '-v',
        n.volume + ':/openstead-disk',
        p.postgres_version === '18' ? 'openstead-local-block-postgres:18' : BLOCK_IMAGE,
        'bash',
        '-euc',
        'if test ! -f /openstead-disk/basebackup-complete; then rm -rf -- "$PGDATA"; install -d -o postgres -g postgres -m 700 "$PGDATA"; gosu postgres pg_basebackup -h "$1" -U openstead_replicator -D "$PGDATA" -X stream -R -C -S "$2" --checkpoint=fast; touch /openstead-disk/basebackup-complete; fi',
        '_',
        diskNames(p.ref).db,
        'osr_' + r.identifier,
      ])
      await docker([
        'run',
        '-d',
        '--name',
        n.db,
        '--label',
        'openstead.replica=' + r.identifier,
        '--label',
        'openstead.project=' + p.ref,
        '--network',
        'openstead-project-' + p.ref,
        '--privileged',
        '--memory',
        String(compute.memory),
        '--memory-swap',
        String(compute.memory * 2),
        '--cpus',
        String(compute.cpus),
        '--pids-limit',
        '128',
        '--restart',
        'unless-stopped',
        '--env-file',
        env,
        '-v',
        n.volume + ':/openstead-disk',
        '-p',
        '127.0.0.1::5432',
        p.postgres_version === '18' ? 'openstead-local-block-postgres:18' : BLOCK_IMAGE,
        'postgres',
        '-c',
        'max_connections=40',
        '-c',
        'shared_buffers=64MB',
      ])
    } else await docker(['start', n.db])
    names = (await docker(['ps', '-a', '--format', '{{.Names}}'])).split('\n')
    const [cfg] =
      await sql`select applied from openstead.project_api_config where project_ref=${p.ref}`
    const settings = cfg?.applied
    await writeFile(
      env,
      `PGRST_DB_URI=postgresql://authenticator:${secret.authenticatorPassword}@${n.db}:5432/postgres\nPGRST_DB_SCHEMAS=${secret.dataApi ? (settings ? settings.db_schema || 'unexposed' : 'public') : 'unexposed'}\nPGRST_DB_EXTRA_SEARCH_PATH=${settings?.db_extra_search_path ?? 'public'}\nPGRST_DB_MAX_ROWS=${settings?.max_rows ?? 1000}\nPGRST_DB_POOL=${settings?.db_pool ?? 10}\nPGRST_DB_ANON_ROLE=anon\nPGRST_JWT_SECRET=${secret.jwtSecret}\nPGRST_SERVER_PORT=3000\n`,
      { mode: 0o600 }
    )
    if (!names.includes(rest))
      await docker([
        'run',
        '-d',
        '--name',
        rest,
        '--label',
        'openstead.replica=' + r.identifier,
        '--label',
        'openstead.project=' + p.ref,
        '--network',
        'openstead-project-' + p.ref,
        '--memory',
        '128m',
        '--cpus',
        '0.25',
        '--pids-limit',
        '64',
        '--security-opt',
        'no-new-privileges',
        '--restart',
        'unless-stopped',
        '--env-file',
        env,
        '-p',
        '127.0.0.1::3000',
        'postgrest/postgrest:v13.0.7',
      ])
    else await docker(['start', rest])
    const ports = await replicaPorts(r.identifier)
    let lastError = 'Replica did not become ready'
    for (let i = 0; i < 60; i++) {
      try {
        const recovery = await docker([
          'exec',
          n.db,
          'psql',
          '-U',
          'openstead_admin',
          '-d',
          'postgres',
          '-AtXc',
          'select pg_is_in_recovery()',
        ])
        const response = await fetch('http://127.0.0.1:' + ports.restPort + '/', {
          signal: AbortSignal.timeout(1000),
        })
        if (!response.ok) lastError = 'Replica API returned ' + response.status
        if (recovery === 't' && response.ok) {
          await measureReplicaLag(r, p)
          return ports
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : 'Replica readiness check failed'
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    throw Error('Replica readiness deadline: ' + lastError)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
export async function measureReplicaLag(r: Replica, p: RuntimeProject) {
  const db = replicaAdmin(p)
  try {
    const [reading] =
      await db`select pg_wal_lsn_diff(pg_current_wal_lsn(),replay_lsn)::float8 as bytes,case when pg_wal_lsn_diff(pg_current_wal_lsn(),replay_lsn)=0 then 0 else extract(epoch from replay_lag)::float8 end as seconds,state from pg_stat_replication where pid=(select active_pid from pg_replication_slots where slot_name=${'osr_' + r.identifier})`
    if (!reading || reading.state !== 'streaming') throw Error('The replica is not streaming.')
    await docker([
      'exec',
      diskNames(r.identifier).db,
      'pg_isready',
      '-U',
      'openstead_admin',
      '-d',
      'postgres',
    ])
    return {
      bytes: Math.max(0, reading.bytes),
      seconds: reading.seconds === null ? null : Math.max(0, reading.seconds),
    }
  } finally {
    await db.end()
  }
}

export async function growReplicaDisks(ref: string, size: number) {
  const { growOwnedFilesystem } = await import('./project-block-storage.ts')
  for (const r of await listReplicaRecords(ref)) {
    if (r.status === 'INIT_READ_REPLICA_FAILED') continue
    if (r.volume_id)
      await localVolume('ModifyVolume', { VolumeId: r.volume_id, Size: String(size) })
    await growOwnedFilesystem(r.identifier, size)
    await sql`update openstead.project_replicas set disk_size=${size} where identifier=${r.identifier}`
  }
}

export async function syncReplicaApiConfig(ref: string) {
  const [p] = await sql<RuntimeProject[]>`select * from openstead.projects where ref=${ref}`
  for (const r of await listReplicaRecords(ref)) {
    if (r.status !== 'ACTIVE_HEALTHY') continue
    await docker(['rm', '-f', diskNames(r.identifier).db.replace(/-db$/, '-rest')])
    const ports = await startReplica(r, p)
    await sql`update openstead.project_replicas set db_port=${ports.dbPort},rest_port=${ports.restPort} where identifier=${r.identifier}`
  }
}
