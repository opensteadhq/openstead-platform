import { runtimeProjectScope } from './runtime-project-scope.ts'
import { postgresPreloadArguments } from './project-integrations-runtime.ts'
import { cp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sql } from './database.ts'
import {
  docker,
  openRuntimeSecrets,
  projectVaultKey,
  runtimeSettings,
  runtimePorts,
  type RuntimeProject,
} from './project-runtime.ts'
import { projectAdmin } from './project-connection-runtime.ts'
import { startBackupServices } from './project-backup-worker.ts'
import {
  pitrPath,
  pitrRemote,
  ensurePitrPath,
  writePitrManifest,
  verifyPitrArchive,
  pitrArchiveSize,
} from './project-pitr-storage.ts'
import { COMPUTE_SIZES, sizeSchema } from './project-compute-catalog.ts'

type Epoch = {
  id: string
  project_ref: string
  started_at: Date | null
  archived_at: Date | null
  base_complete: boolean
}
async function configureArchive(p: RuntimeProject, epoch: string | null) {
  const db = projectAdmin(p)
  try {
    await db.unsafe("alter system set archive_mode='on'")
    const command = epoch
      ? `mkdir -p ${pitrRemote(epoch)}/wal && (test ! -f ${pitrRemote(epoch)}/wal/%f.gz && gzip -c %p > ${pitrRemote(epoch)}/wal/%f.gz.tmp && mv ${pitrRemote(epoch)}/wal/%f.gz.tmp ${pitrRemote(epoch)}/wal/%f.gz || (gzip -dc ${pitrRemote(epoch)}/wal/%f.gz | cmp -s %p -))`
      : '/bin/true'
    const [q] =
      await db`select format('alter system set archive_command=%L',${command}::text) as query`
    await db.unsafe(q.query)
    await db`select pg_reload_conf()`
  } finally {
    await db.end()
  }
}
async function enable(p: RuntimeProject, epoch: Epoch) {
  const base = `openstead-project-${p.ref}-db`,
    remote = pitrRemote(epoch.id),
    path = pitrPath(p.ref, epoch.id)
  await sql`update openstead.projects set provisioning_step='Preparing continuous WAL backups' where ref=${p.ref}`
  await docker([
    'exec',
    base,
    'sh',
    '-euc',
    `mkdir -p ${remote}/wal; chown -R postgres:postgres ${remote}; chmod 700 ${remote}`,
  ])
  await configureArchive(p, epoch.id)
  await docker(['restart', '--time', '10', base])
  let ready = false
  for (let i = 0; i < 60; i++) {
    try {
      await docker(['exec', base, 'pg_isready', '-U', 'openstead_admin', '-d', 'postgres'])
      ready = true
      break
    } catch {
      await new Promise((r) => setTimeout(r, 300))
    }
  }
  if (!ready) throw Error('PITR database restart failed')
  const ports = await runtimePorts(p.ref)
  p.db_port = ports.dbPort
  await sql`update openstead.projects set db_port=${ports.dbPort},rest_port=${ports.restPort} where ref=${p.ref}`
  if (!epoch.base_complete) {
    await rm(path, { recursive: true, force: true })
    await ensurePitrPath(p.ref, epoch.id)
    await docker([
      'exec',
      '--user',
      'postgres',
      base,
      'sh',
      '-euc',
      `rm -rf ${remote}/base; mkdir -p ${remote}/wal; pg_basebackup -U openstead_admin -D ${remote}/base -Fp -X stream --checkpoint=fast --no-password; tar -C ${remote}/base -cf ${remote}/base.tar .`,
    ])
    await docker(['cp', base + ':' + remote + '/base.tar', join(path, 'base.tar')])
    const db = projectAdmin(p)
    try {
      const [time] = await db`select clock_timestamp() as time`
      await sql`update openstead.project_pitr_epochs set base_complete=true,started_at=${time.time} where id=${epoch.id}`
    } finally {
      await db.end()
    }
    await docker(['exec', base, 'rm', '-rf', remote + '/base', remote + '/base.tar'])
  }
  await startBackupServices(p)
  await sql`update openstead.project_pitr set state='ready',error=null,updated_at=now() where project_ref=${p.ref}`
  await sql`update openstead.projects set status='ACTIVE_HEALTHY',provisioning_step='Ready',initialization_error=null where ref=${p.ref}`
}
async function archive(p: RuntimeProject, epoch: Epoch) {
  const base = `openstead-project-${p.ref}-db`,
    remote = pitrRemote(epoch.id),
    path = await ensurePitrPath(p.ref, epoch.id)
  const db = projectAdmin(p)
  let target: Date, wal: string
  try {
    const [time] = await db`select clock_timestamp() as time`
    target = time.time
    // A committed marker after the advertised target lets PostgreSQL prove it reached that time.
    await db`create schema if not exists openstead_pitr`
    await db`revoke all on schema openstead_pitr from public,postgres`
    await db`create table if not exists openstead_pitr.archive_marker(id boolean primary key default true,at timestamptz not null)`
    await db`insert into openstead_pitr.archive_marker values(true,clock_timestamp()) on conflict(id) do update set at=excluded.at`
    const [position] = await db`select pg_walfile_name(pg_current_wal_lsn()) as file`
    wal = position.file
    await db`select pg_switch_wal()`
  } finally {
    await db.end()
  }
  let copied = false
  for (let i = 0; i < 40; i++) {
    try {
      await docker(['exec', base, 'test', '-f', remote + '/wal/' + wal + '.gz'])
      copied = true
      break
    } catch {
      await new Promise((r) => setTimeout(r, 250))
    }
  }
  if (!copied) throw Error('WAL archiver did not complete')
  await docker(['cp', base + ':' + remote + '/wal/.', join(path, 'wal')])
  if ((await pitrArchiveSize(p.ref, epoch.id)) > 2 * 1024 ** 3)
    throw Error(
      'The development WAL archive reached its 2 GB limit. Disable PITR or export the database.'
    )
  await writePitrManifest(p.ref, epoch.id)
  await sql`update openstead.project_pitr_epochs set archived_at=${target!} where id=${epoch.id}`
  await sql`update openstead.project_pitr set error=null,updated_at=now() where project_ref=${p.ref}`
}
async function rotate(p: RuntimeProject, previous: Epoch) {
  const [next] = await sql<
    Epoch[]
  >`insert into openstead.project_pitr_epochs(project_ref) values(${p.ref}) returning *`
  const base = `openstead-project-${p.ref}-db`,
    remote = pitrRemote(next.id),
    path = await ensurePitrPath(p.ref, next.id)
  // Keep the previous archiver running until the replacement base is complete.
  await docker([
    'exec',
    '--user',
    'postgres',
    base,
    'sh',
    '-euc',
    `mkdir -p ${remote}/wal; pg_basebackup -U openstead_admin -D ${remote}/base -Fp -X stream --checkpoint=fast --no-password; tar -C ${remote}/base -cf ${remote}/base.tar .`,
  ])
  await docker(['cp', base + ':' + remote + '/base.tar', join(path, 'base.tar')])
  const db = projectAdmin(p)
  let started: Date
  try {
    const [time] = await db`select clock_timestamp() as time`
    started = time.time
  } finally {
    await db.end()
  }
  await archive(p, previous)
  const label = await docker(['exec', base, 'cat', remote + '/base/backup_label'])
  const firstWal = label.match(/file ([0-9A-F]{24})/)?.[1]
  if (!firstWal) throw Error('Physical backup has no starting WAL segment')
  const oldWal = join(pitrPath(p.ref, previous.id), 'wal')
  for (const file of await readdir(oldWal)) {
    if (
      /^[0-9A-F]{8}\.history\.gz$/.test(file) ||
      (/^[0-9A-F]{24}(?:\.[0-9A-F]{8}\.backup)?\.gz$/.test(file) && file.slice(0, 24) >= firstWal)
    )
      await cp(join(oldWal, file), join(path, 'wal', file))
  }
  await configureArchive(p, next.id)
  await sql.begin(async (tx) => {
    await tx`update openstead.project_pitr_epochs set base_complete=true,started_at=${started!} where id=${next.id}`
    await tx`update openstead.project_pitr_epochs set ended_at=now() where id=${previous.id}`
    await tx`update openstead.project_pitr set epoch=${next.id},updated_at=now() where project_ref=${p.ref}`
  })
  await docker(['exec', base, 'rm', '-rf', remote + '/base', remote + '/base.tar'])
  await archive(p, { ...next, base_complete: true, started_at: started! })
}
export async function restorePitr(
  p: RuntimeProject,
  j: { id: string; pitr_epoch: string; recovery_target: Date }
) {
  const path = pitrPath(p.ref, j.pitr_epoch)
  await verifyPitrArchive(p.ref, j.pitr_epoch)
  const base = `openstead-project-${p.ref}-db`,
    old = base + '-before-restore-' + j.id,
    stage = '/var/lib/postgresql/data/pitr-' + j.id
  await sql`update openstead.project_backup_restores set phase='restoring' where id=${j.id}`
  await docker(['cp', join(path, 'base.tar'), base + ':/tmp/openstead-pitr-restore.tar'])
  const target = j.recovery_target.toISOString().replace('T', ' ').replace('Z', '+00')
  await docker([
    'exec',
    base,
    'sh',
    '-euc',
    `mkdir -p ${stage}; tar -xf /tmp/openstead-pitr-restore.tar -C ${stage}; rm /tmp/openstead-pitr-restore.tar; rm -f ${stage}/postmaster.pid ${stage}/standby.signal; chown -R postgres:postgres ${stage}; chmod 700 ${stage}; printf '%s\\n' "restore_command = 'gzip -dc /recovery-wal/%f.gz > %p'" "recovery_target_time = '${target}'" "recovery_target_action = 'promote'" "recovery_target_timeline = 'current'" "archive_command = '/bin/true'" >> ${stage}/postgresql.auto.conf; touch ${stage}/recovery.signal; chown postgres:postgres ${stage}/recovery.signal`,
  ])
  await docker([
    'stop',
    '--time',
    '3',
    `openstead-project-${p.ref}-pooler`,
    `openstead-project-${p.ref}-rest`,
  ])
  await docker(['stop', '--time', '10', base])
  await docker(['rename', base, old])
  const disk = await sql`select 1 from openstead.project_disks where project_ref=${p.ref}`
  const image = await docker(['inspect', '--format', '{{.Config.Image}}', old]),
    compute = COMPUTE_SIZES[sizeSchema.parse(p.compute_size ?? 'nano')]
  const secret = openRuntimeSecrets(p.runtime_secrets!)
  const env = join(path, `vault-${j.id}.env`)
  await writeFile(env, `OPENSTEAD_VAULT_ROOT_KEY=${projectVaultKey(secret)}\n`, { mode: 0o600 })
  try {
    await docker([
      'run',
      '-d',
      '--name',
      base,
      '--network',
      `openstead-project-${p.ref}`,
      '--label',
      `openstead.project=${p.ref}`,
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
      '-e',
      `PGDATA=${stage}`,
      '-e',
      `OPENSTEAD_PGDATA=${stage}`,
      '-v',
      `openstead-project-${p.ref}-data:${disk.length ? '/openstead-disk' : '/var/lib/postgresql/data'}`,
      '-v',
      join(path, 'wal') + ':/recovery-wal:ro',
      '-p',
      `127.0.0.1:${p.db_port}:5432`,
      image,
      ...(await postgresPreloadArguments(image)),
      '-D',
      stage,
      '-c',
      'max_connections=40',
      '-c',
      'shared_buffers=64MB',
    ])
  } finally {
    await rm(env, { force: true })
  }
  let recovered = false
  for (let i = 0; i < 90; i++) {
    try {
      const result = await docker([
        'exec',
        base,
        'psql',
        '-U',
        'openstead_admin',
        '-d',
        'postgres',
        '-Atc',
        'select not pg_is_in_recovery()',
      ])
      if (result === 't') {
        recovered = true
        break
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 300))
  }
  if (!recovered) throw Error('Recovery did not reach the selected target')
  const db = projectAdmin(p)
  try {
    const [q] =
      await db`select format('alter role postgres password %L;alter role authenticator password %L',${secret.password}::text,${secret.authenticatorPassword}::text) as query`
    const [directory] = await db`select current_setting('data_directory') as path`
    if (directory.path !== stage) throw Error('Recovery runtime selected the wrong data directory')
    await db.unsafe(q.query).simple()
  } finally {
    await db.end()
  }
  await sql.begin(async (tx) => {
    await tx`update openstead.project_backup_restores set phase='active' where id=${j.id}`
    await tx`update openstead.project_pitr_epochs set ended_at=now() where project_ref=${p.ref} and ended_at is null`
    const [next] =
      await tx`insert into openstead.project_pitr_epochs(project_ref) values(${p.ref}) returning id`
    await tx`update openstead.project_pitr set state='enabling',epoch=${next.id},updated_at=now() where project_ref=${p.ref}`
  })
  await startBackupServices(p)
}
let running = false
export async function runProjectPitr() {
  if (running || runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker') return
  running = true
  const lock = await sql.reserve()
  let owns = false
  try {
    const [claim] = await lock`select pg_try_advisory_lock(714015) as acquired`
    owns = claim.acquired
    if (!owns) return
    const expired = await sql<
      Epoch[]
    >`select e.* from openstead.project_pitr_epochs e join openstead.project_pitr c on c.project_ref=e.project_ref where ${runtimeProjectScope('e.project_ref')} and e.ended_at<now()-c.retention_days*interval '1 day' and not exists(select 1 from openstead.project_backup_restores r where r.pitr_epoch=e.id and r.status='pending')`
    for (const e of expired) {
      await sql`update openstead.project_backup_restores set pitr_epoch=null where pitr_epoch=${e.id}`
      await rm(pitrPath(e.project_ref, e.id), { recursive: true, force: true })
      try {
        await docker([
          'exec',
          `openstead-project-${e.project_ref}-db`,
          'rm',
          '-rf',
          pitrRemote(e.id),
        ])
      } catch {
        /* A stopped container is removed with its project runtime. */
      }
      await sql`delete from openstead.project_pitr_epochs where id=${e.id}`
    }
    const rows = await sql<
      (RuntimeProject & { pitr_state: string; epoch: string; retention_days: number })[]
    >`select p.*,c.state as pitr_state,c.epoch,c.retention_days from openstead.project_pitr c join openstead.projects p on p.ref=c.project_ref where ${runtimeProjectScope('p.ref')} and c.state in ('enabling','ready','disabling','failed') and p.status in ('ACTIVE_HEALTHY','RESTARTING') and (c.state<>'failed' or p.status='RESTARTING') and (c.state<>'ready' or exists(select 1 from openstead.project_pitr_epochs e where e.id=c.epoch and (e.archived_at is null or e.archived_at<now()-interval '2 minutes' or e.started_at<now()-interval '1 day'))) order by c.updated_at limit 1`
    for (const p of rows) {
      try {
        const ports = await runtimePorts(p.ref)
        p.db_port = ports.dbPort
        await sql`update openstead.projects set db_port=${ports.dbPort},rest_port=${ports.restPort} where ref=${p.ref}`
        if (p.pitr_state === 'failed') {
          if (p.status === 'RESTARTING') {
            await configureArchive(p, null)
            await startBackupServices(p)
            await sql`update openstead.projects set status='ACTIVE_HEALTHY' where ref=${p.ref}`
          }
          continue
        }
        if (p.pitr_state === 'disabling') {
          await configureArchive(p, null)
          await sql`update openstead.project_pitr_epochs set ended_at=now() where project_ref=${p.ref} and ended_at is null`
          await sql`update openstead.project_pitr set state='disabled',updated_at=now(),error=null where project_ref=${p.ref}`
          await sql`update openstead.projects set status='ACTIVE_HEALTHY',provisioning_step='Ready' where ref=${p.ref}`
          continue
        }
        const [epoch] = await sql<
          Epoch[]
        >`select * from openstead.project_pitr_epochs where id=${p.epoch}`
        if (p.pitr_state === 'enabling') {
          await enable(p, epoch)
        }
        const [fresh] = await sql<
          Epoch[]
        >`select * from openstead.project_pitr_epochs where id=${p.epoch}`
        if (fresh.started_at && Date.now() - fresh.started_at.getTime() > 86400000)
          await rotate(p, fresh)
        else if (!fresh.archived_at || Date.now() - fresh.archived_at.getTime() > 120000)
          await archive(p, fresh)
      } catch {
        await sql`update openstead.project_pitr set state='failed',error='Continuous backup could not complete. Check storage and project readiness, then enable PITR again.',updated_at=now() where project_ref=${p.ref}`
        try {
          await configureArchive(p, null)
          await startBackupServices(p)
          await sql`update openstead.projects set status='ACTIVE_HEALTHY' where ref=${p.ref} and status='RESTARTING'`
        } catch {}
      }
    }
  } finally {
    if (owns) await lock`select pg_advisory_unlock(714015)`
    lock.release()
    running = false
  }
}
