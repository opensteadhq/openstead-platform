import { runtimeProjectScope } from './runtime-project-scope.ts'
import { UPGRADE_IMAGE, UPGRADE_BLOCK_IMAGE } from './project-upgrade-catalog.ts'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import postgres from 'postgres'
import { sql } from './database.ts'
import {
  docker,
  runtimeSettings,
  runtimePorts,
  openRuntimeSecrets,
  type RuntimeProject,
} from './project-runtime.ts'
import { projectAdmin, reconcileConnections } from './project-connection-runtime.ts'
import { COMPUTE_SIZES, sizeSchema } from './project-compute-catalog.ts'
type Job = { id: string; project_ref: string; target_version: string; progress: string }
async function log(j: Job, progress: string, message: string) {
  await sql.begin(async (tx) => {
    await tx`update openstead.project_upgrade_jobs set progress=${progress},updated_at=now() where id=${j.id}`
    await tx`insert into openstead.project_upgrade_logs(job_id,project_ref,event_message) values(${j.id},${j.project_ref},${message})`
  })
}
async function exists(name: string) {
  try {
    await docker(['inspect', name])
    return true
  } catch {
    return false
  }
}
async function startServices(p: RuntimeProject) {
  const n = `openstead-project-${p.ref}`
  await docker(['restart', n + '-rest'])
  const ports = await runtimePorts(p.ref)
  await sql`update openstead.projects set db_port=${ports.dbPort},rest_port=${ports.restPort} where ref=${p.ref}`
  await reconcileConnections({ ...p, db_port: ports.dbPort }, {})
  if (p.storage_port)
    await (
      await import('./project-storage-runtime.ts')
    ).ensureProjectStorage({ ...p, db_port: ports.dbPort })
  await (
    await import('./project-engine-lifecycle.ts')
  ).restoreProjectEngines({ ...p, db_port: ports.dbPort })
  for (let i = 0; i < 30; i++) {
    try {
      if (
        (await fetch(`http://127.0.0.1:${ports.restPort}/`, { signal: AbortSignal.timeout(1000) }))
          .ok
      )
        return
    } catch {}
    await new Promise((r) => setTimeout(r, 300))
  }
  throw Error('Data API readiness failed')
}
async function recover(p: RuntimeProject) {
  const base = `openstead-project-${p.ref}-db`,
    old = base + '-before-upgrade'
  if (await exists(old)) {
    if (await exists(base)) await docker(['rm', '-f', '-v', base])
    await docker(['rename', old, base])
  }
  await docker(['start', base])
  for (let i = 0; i < 60; i++) {
    try {
      await docker(['exec', base, 'pg_isready', '-U', 'openstead_admin', '-d', 'postgres'])
      break
    } catch {
      await new Promise((r) => setTimeout(r, 300))
    }
  }
  await docker([
    'exec',
    base,
    'sh',
    '-euc',
    'PGDATA=$(psql -U openstead_admin -d postgres -Atc \'show data_directory\'); if test -f "$PGDATA/pg_hba.conf.before-upgrade"; then cp "$PGDATA/pg_hba.conf.before-upgrade" "$PGDATA/pg_hba.conf"; fi',
  ])
  await docker([
    'exec',
    base,
    'psql',
    '-U',
    'openstead_admin',
    '-d',
    'postgres',
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    'select pg_reload_conf()',
  ])
  await startServices(p)
}
async function upgrade(p: RuntimeProject, j: Job) {
  const n = `openstead-project-${p.ref}`,
    base = n + '-db',
    backup = n + '-upgrade-' + j.id
  const directory = await mkdtemp(join(tmpdir(), 'openstead-upgrade-'))
  const disk = await sql`select 1 from openstead.project_disks where project_ref=${p.ref}`
  const image = disk.length ? UPGRADE_BLOCK_IMAGE : UPGRADE_IMAGE
  try {
    const sourceDb = projectAdmin(p)
    let logSettings: { name: string; setting: string }[]
    try {
      logSettings = await sourceDb<
        { name: string; setting: string }[]
      >`select name,setting from pg_settings where name in ('log_connections','log_disconnections')`
    } finally {
      await sourceDb.end()
    }
    await log(j, '1_started', 'Preparing the target database image')
    await docker(['image', 'inspect', image])
    await log(j, '2_launched_upgraded_instance', 'Target image is available')
    await log(
      j,
      '3_detached_volume_from_upgraded_instance',
      'Checking source database and backup capacity'
    )
    await docker(['stop', '--time', '3', n + '-pooler', n + '-rest'])
    await log(
      j,
      '4_attached_volume_to_original_instance',
      'Client services stopped; taking the offline upgrade backup'
    )
    await docker([
      'exec',
      base,
      'sh',
      '-euc',
      'PGDATA=$(psql -U openstead_admin -d postgres -Atc \'show data_directory\'); cp "$PGDATA/pg_hba.conf" "$PGDATA/pg_hba.conf.before-upgrade"; printf "local all openstead_admin trust\nhost all openstead_admin 0.0.0.0/0 scram-sha-256\nlocal all all reject\nhost all all 0.0.0.0/0 reject\nhost all all ::/0 reject\n" > "$PGDATA/pg_hba.conf"',
    ])
    await docker([
      'exec',
      base,
      'psql',
      '-U',
      'openstead_admin',
      '-d',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      "select pg_reload_conf(); select pg_terminate_backend(pid) from pg_stat_activity where pid<>pg_backend_pid() and backend_type='client backend'",
    ])
    await docker([
      'exec',
      base,
      'sh',
      '-euc',
      'umask 077; pg_dumpall -U openstead_admin --roles-only > /tmp/openstead-upgrade-roles.sql; PGOPTIONS="-c event_triggers=off" pg_dump -U openstead_admin -d postgres --create -Fc -f /tmp/openstead-upgrade.dump',
    ])
    await docker(['cp', base + ':/tmp/openstead-upgrade-roles.sql', join(directory, 'roles.sql')])
    await docker(['cp', base + ':/tmp/openstead-upgrade.dump', join(directory, 'database.dump')])
    await log(
      j,
      '4_attached_volume_to_original_instance',
      'Copying the offline backup to protected storage'
    )
    const roles = await readFile(join(directory, 'roles.sql'), 'utf8')
    await writeFile(
      join(directory, 'roles.sql'),
      roles.replace(/^CREATE ROLE openstead_admin;\r?\n/m, ''),
      { mode: 0o600 }
    )
    await docker(['volume', 'create', '--label', `openstead.project=${p.ref}`, backup])
    await docker([
      'create',
      '--name',
      backup,
      '--network',
      'none',
      '-v',
      backup + ':/backup',
      UPGRADE_IMAGE,
      'true',
    ])
    await docker(['cp', join(directory, 'roles.sql'), backup + ':/backup/roles.sql'])
    await docker(['cp', join(directory, 'database.dump'), backup + ':/backup/database.dump'])
    await log(j, '4_attached_volume_to_original_instance', 'Protected backup stored')
    await docker(['rm', '-v', backup])
    await docker([
      'exec',
      base,
      'sh',
      '-euc',
      'PGDATA=$(psql -U openstead_admin -d postgres -Atc \'show data_directory\'); cp "$PGDATA/pg_hba.conf.before-upgrade" "$PGDATA/pg_hba.conf"; rm -f /tmp/openstead-upgrade-roles.sql /tmp/openstead-upgrade.dump',
    ])
    await docker(['stop', '--time', '10', base])
    await docker(['rename', base, base + '-before-upgrade'])
    const secret = openRuntimeSecrets(p.runtime_secrets!),
      compute = COMPUTE_SIZES[sizeSchema.parse(p.compute_size ?? 'nano')]
    const env = join(directory, 'database.env')
    await writeFile(
      env,
      `POSTGRES_DB=postgres\nPOSTGRES_USER=openstead_admin\nPOSTGRES_PASSWORD=${secret.adminPassword}\nPGDATA=/var/lib/postgresql/data/pg18-${j.id}\nOPENSTEAD_PGDATA=/var/lib/postgresql/data/pg18-${j.id}\n`,
      { mode: 0o600 }
    )
    await log(j, '5_initiated_data_upgrade', 'Starting PostgreSQL 18 in a separate data directory')
    await docker([
      'run',
      '-d',
      '--name',
      base,
      '--label',
      `openstead.project=${p.ref}`,
      '--network',
      n,
      '--memory',
      String(compute.memory),
      '--cpus',
      String(compute.cpus),
      '--pids-limit',
      '128',
      '--restart',
      'unless-stopped',
      ...(disk.length ? ['--privileged'] : ['--security-opt', 'no-new-privileges']),
      '--env-file',
      env,
      '-v',
      n + '-data:' + (disk.length ? '/openstead-disk' : '/var/lib/postgresql/data'),
      '-v',
      backup + ':/backup:ro',
      '-p',
      `127.0.0.1:${p.db_port}:5432`,
      image,
      '-c',
      'max_connections=40',
      '-c',
      'shared_buffers=64MB',
    ])
    let ready = false
    for (let i = 0; i < 60; i++) {
      try {
        await docker([
          'exec',
          base,
          'sh',
          '-euc',
          'test "$(cat /proc/1/comm)" = postgres; pg_isready -U openstead_admin -d postgres',
        ])
        ready = true
        break
      } catch {
        await new Promise((r) => setTimeout(r, 300))
      }
    }
    if (!ready) throw Error('Target database readiness failed')
    await docker([
      'exec',
      base,
      'psql',
      '-U',
      'openstead_admin',
      '-d',
      'template1',
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      '/backup/roles.sql',
    ])
    await docker([
      'exec',
      base,
      'psql',
      '-U',
      'openstead_admin',
      '-d',
      'template1',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      'drop database postgres;',
    ])
    await docker([
      'exec',
      base,
      'psql',
      '-U',
      'openstead_admin',
      '-d',
      'template1',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      'alter role postgres createdb;',
    ])
    await docker([
      'exec',
      '-e',
      'PGOPTIONS=-c event_triggers=off -c statement_timeout=0 -c lock_timeout=5000',
      base,
      'pg_restore',
      '-U',
      'openstead_admin',
      '-d',
      'template1',
      '--create',
      '--use-set-session-authorization',
      '--exit-on-error',
      '/backup/database.dump',
    ])
    await docker([
      'exec',
      base,
      'psql',
      '-U',
      'openstead_admin',
      '-d',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      'alter role postgres nocreatedb;',
    ])
    await log(j, '6_completed_data_upgrade', 'Restored database objects, owners, roles and data')
    await docker([
      'exec',
      base,
      'psql',
      '-U',
      'openstead_admin',
      '-d',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      'analyze;',
    ])
    await log(j, '7_detached_volume_from_original_instance', 'Checking the restored database')
    const db = postgres({
      host: '127.0.0.1',
      port: p.db_port!,
      username: 'postgres',
      password: secret.password,
      database: 'postgres',
      max: 1,
      connect_timeout: 3,
    })
    try {
      const [v] = await db`select current_setting('server_version_num')::int as version`
      if (v.version < 180000 || v.version >= 190000) throw Error('Unexpected target version')
      await db`select count(*) from pg_class`
    } finally {
      await db.end()
    }
    for (const setting of logSettings) {
      const value = setting.setting === 'on' ? 'on' : 'off'
      await docker([
        'exec',
        base,
        'psql',
        '-U',
        'openstead_admin',
        '-d',
        'postgres',
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        `alter system set ${setting.name === 'log_connections' ? 'log_connections' : 'log_disconnections'}='${value}';`,
      ])
    }
    await docker([
      'exec',
      base,
      'psql',
      '-U',
      'openstead_admin',
      '-d',
      'postgres',
      '-c',
      'select pg_reload_conf()',
    ])
    await log(j, '8_attached_volume_to_upgraded_instance', 'Activating the upgraded database')
    // Commit the new lineage before reopening endpoints. Recovery must never discard writes accepted after cutover.
    await sql.begin(async (tx) => {
      await tx`update openstead.projects set postgres_version='18',updated_at=now() where ref=${p.ref}`
      await tx`update openstead.project_upgrade_jobs set progress='9_completed_upgrade',updated_at=now() where id=${j.id}`
    })
    await startServices({ ...p, postgres_version: '18' })
    await sql.begin(async (tx) => {
      await tx`update openstead.projects set status='ACTIVE_HEALTHY',postgres_version='18',updated_at=now() where ref=${p.ref}`
      await tx`update openstead.project_upgrade_jobs set status='succeeded',progress='9_completed_upgrade',updated_at=now() where id=${j.id}`
      await tx`insert into openstead.project_upgrade_logs(job_id,project_ref,event_message) values(${j.id},${p.ref},'PostgreSQL 18 is online. The source database and logical backup are retained for recovery.')`
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
let running = false
export async function runProjectUpgrades() {
  if (running || runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker') return
  running = true
  const lock = await sql.reserve()
  try {
    const [claim] = await lock`select pg_try_advisory_lock(714030) as acquired`
    if (!claim.acquired) return
    try {
      const jobs = await sql<
        Job[]
      >`select * from openstead.project_upgrade_jobs where status='pending' and ${runtimeProjectScope('project_ref')} order by created_at limit 1`
      for (const job of jobs) {
        const [p] = await sql<
          RuntimeProject[]
        >`select * from openstead.projects where ref=${job.project_ref}`
        try {
          if (job.progress !== '0_requested') throw Error('Interrupted upgrade')
          await upgrade(p, job)
        } catch {
          const [current] = await sql<
            RuntimeProject[]
          >`select * from openstead.projects where ref=${p.ref}`
          const cutover = current.postgres_version === '18'
          let recovered = false
          try {
            if (cutover) await startServices(current)
            else await recover(p)
            recovered = true
          } catch {}
          await sql.begin(async (tx) => {
            await tx`update openstead.project_upgrade_jobs set status=${cutover && recovered ? 'succeeded' : 'failed'},error=${cutover && recovered ? null : '8_upgrade_completion_failed'},updated_at=now() where id=${job.id}`
            await tx`update openstead.projects set status=${recovered ? 'ACTIVE_HEALTHY' : 'ACTIVE_UNHEALTHY'},updated_at=now() where ref=${p.ref}`
            await tx`insert into openstead.project_upgrade_logs(job_id,project_ref,event_message) values(${job.id},${p.ref},${cutover && recovered ? 'Upgrade completed. Client services recovered on PostgreSQL 18.' : recovered ? 'Upgrade failed. The original database was restored and is online. Resolve the preflight checks before retrying.' : 'Upgrade failed and automatic recovery needs attention. The source data and backup have been retained. Contact support.'})`
          })
        }
      }
    } finally {
      await lock`select pg_advisory_unlock(714030)`
    }
  } finally {
    lock.release()
    running = false
  }
}
export async function removeUpgradeArtifacts(ref: string) {
  const base = `openstead-project-${ref}-db-before-upgrade`
  if (await exists(base)) await docker(['rm', '-f', '-v', base])
  const volumes = (await docker(['volume', 'ls', '--format', '{{.Name}}'])).split('\n')
  for (const v of volumes)
    if (v.startsWith(`openstead-project-${ref}-upgrade-`)) await docker(['volume', 'rm', v])
}
