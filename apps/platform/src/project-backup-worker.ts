import { runtimeProjectScope } from './runtime-project-scope.ts'
import { postgresPreloadArguments } from './project-integrations-runtime.ts'
import { writeFile, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { sql } from './database.ts'
import {
  docker,
  runtimeSettings,
  runtimePorts,
  openRuntimeSecrets,
  projectVaultKey,
  sealRuntimeSecrets,
  type RuntimeProject,
} from './project-runtime.ts'
import { projectAdmin, reconcileConnections } from './project-connection-runtime.ts'
import { COMPUTE_SIZES, sizeSchema } from './project-compute-catalog.ts'
import {
  backupDirectory,
  backupPath,
  prepareBackupDirectory,
  checksum,
  protectBackupFiles,
  rolesSchema,
  verifyBackup,
} from './project-backup-storage.ts'

type Backup = { id: number; project_ref: string; storage_key: string }
type Restore = {
  id: string
  backup_id: number
  source_ref: string
  target_ref: string
  phase: string
  actor_id: string | null
  pitr_epoch: string | null
  recovery_target: Date | null
}
async function exists(name: string) {
  try {
    await docker(['inspect', name])
    return true
  } catch {
    return false
  }
}
async function takeBackup(p: RuntimeProject, b: Backup) {
  const base = `openstead-project-${p.ref}-db`,
    file = `/tmp/openstead-backup-${b.storage_key}.dump`
  await rm(join(backupDirectory, b.storage_key), { recursive: true, force: true })
  await prepareBackupDirectory(b.storage_key)
  const db = projectAdmin(p)
  try {
    const [size] = await db`select pg_database_size('postgres')::float8 as bytes`
    if (size.bytes > 256 * 1024 ** 2)
      throw Error('The development backup limit is 256 MB. Export the database with the CLI.')
    const roles =
      await db`select rolname as name,rolcanlogin as login,rolinherit as inherit,rolcreaterole as createrole,rolbypassrls as bypassrls,rolpassword as password,rolconnlimit as "connectionLimit" from pg_authid where rolname !~ '^pg_' and rolname<>'openstead_admin' and not rolsuper`
    const grants =
      await db`select r.rolname as role,m.rolname as member from pg_auth_members a join pg_roles r on r.oid=a.roleid join pg_roles m on m.oid=a.member where r.rolname !~ '^pg_' and m.rolname !~ '^pg_' and r.rolname<>'openstead_admin' and m.rolname<>'openstead_admin'`
    await writeFile(backupPath(b.storage_key, 'roles.json'), JSON.stringify({ roles, grants }), {
      mode: 0o600,
    })
    const image = await docker(['inspect', '--format', '{{.Config.Image}}', base])
    await docker([
      'exec',
      '-e',
      'PGOPTIONS=-c event_triggers=off -c statement_timeout=25000',
      base,
      'pg_dump',
      '-U',
      'openstead_admin',
      '-d',
      'postgres',
      '--create',
      '--format=custom',
      '--file=' + file,
    ])
    await docker(['cp', base + ':' + file, backupPath(b.storage_key)])
    if ((await stat(backupPath(b.storage_key))).size > 512 * 1024 ** 2)
      throw Error('The backup archive exceeds the development limit.')
    await writeFile(
      backupPath(b.storage_key, 'manifest.json'),
      JSON.stringify({
        version: 1,
        image,
        postgresVersion: p.postgres_version ?? '17',
        archive: await checksum(backupPath(b.storage_key)),
        roles: await checksum(backupPath(b.storage_key, 'roles.json')),
      }),
      { mode: 0o600 }
    )
    await protectBackupFiles(b.storage_key)
    await verifyBackup(b.storage_key)
    await sql`update openstead.project_backups set status='COMPLETED',finished_at=now(),error=null where id=${b.id}`
  } finally {
    await db.end()
    await docker(['exec', base, 'rm', '-f', file]).catch(() => {})
  }
}
export async function startBackupServices(p: RuntimeProject) {
  await docker(['start', `openstead-project-${p.ref}-db`])
  await docker(['restart', `openstead-project-${p.ref}-rest`])
  const ports = await runtimePorts(p.ref)
  await sql`update openstead.projects set db_port=${ports.dbPort},rest_port=${ports.restPort} where ref=${p.ref}`
  await reconcileConnections({ ...p, db_port: ports.dbPort }, {})
  if (p.auth_port) {
    const { ensureProjectAuth } = await import('./project-auth-runtime.ts')
    await ensureProjectAuth({ ...p, db_port: ports.dbPort })
  }
  if (p.storage_port)
    await (
      await import('./project-storage-runtime.ts')
    ).ensureProjectStorage({ ...p, db_port: ports.dbPort })
  await (
    await import('./project-engine-lifecycle.ts')
  ).restoreProjectEngines({ ...p, db_port: ports.dbPort })
  for (let i = 0; i < 40; i++) {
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
async function recover(p: RuntimeProject, j: Restore) {
  const base = `openstead-project-${p.ref}-db`,
    old = base + '-before-restore-' + j.id
  if (await exists(old)) {
    if (await exists(base)) await docker(['rm', '-f', '-v', base])
    await docker(['rename', old, base])
  }
  await startBackupServices(p)
}
async function restore(p: RuntimeProject, j: Restore, b: Backup) {
  const manifest = await verifyBackup(b.storage_key)
  if (manifest.postgresVersion !== (p.postgres_version ?? '17'))
    throw Error('Restore requires the same PostgreSQL major version.')
  const base = `openstead-project-${p.ref}-db`,
    old = base + '-before-restore-' + j.id,
    secret = openRuntimeSecrets(p.runtime_secrets!),
    compute = COMPUTE_SIZES[sizeSchema.parse(p.compute_size ?? 'nano')]
  const [source] = await sql<
    RuntimeProject[]
  >`select * from openstead.projects where ref=${j.source_ref}`
  if (!source?.runtime_secrets) throw Error('The source project encryption key is unavailable.')
  const restoredSecrets = sealRuntimeSecrets({
    ...secret,
    vaultRootKey: projectVaultKey(openRuntimeSecrets(source.runtime_secrets)),
  })
  const disk = await sql`select 1 from openstead.project_disks where project_ref=${p.ref}`
  const image = await docker(['inspect', '--format', '{{.Config.Image}}', base])
  await sql`update openstead.project_backup_restores set phase='restoring' where id=${j.id}`
  await sql`update openstead.projects set provisioning_step='Restoring database objects and data' where ref=${p.ref}`
  await docker([
    'stop',
    '--time',
    '3',
    `openstead-project-${p.ref}-pooler`,
    `openstead-project-${p.ref}-rest`,
  ])
  await docker(['stop', '--time', '10', base])
  await docker(['rename', base, old])
  const env = join(backupDirectory, b.storage_key, `restore-${j.id}.env`)
  try {
    await writeFile(
      env,
      `POSTGRES_USER=openstead_admin\nPOSTGRES_DB=postgres\nPOSTGRES_PASSWORD=${secret.adminPassword}\nOPENSTEAD_VAULT_ROOT_KEY=${projectVaultKey(openRuntimeSecrets(restoredSecrets))}\nPGDATA=/var/lib/postgresql/data/restore-${j.id}\nOPENSTEAD_PGDATA=/var/lib/postgresql/data/restore-${j.id}\n`,
      { mode: 0o600 }
    )
    await docker([
      'run',
      '-d',
      '--name',
      base,
      '--label',
      `openstead.project=${p.ref}`,
      '--network',
      `openstead-project-${p.ref}`,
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
      `openstead-project-${p.ref}-data:${disk.length ? '/openstead-disk' : '/var/lib/postgresql/data'}`,
      '-v',
      join(backupDirectory, b.storage_key) + ':/backup:ro',
      '-p',
      `127.0.0.1:${p.db_port}:5432`,
      image,
      'postgres',
      ...(await postgresPreloadArguments(image)),
      '-D',
      `/var/lib/postgresql/data/restore-${j.id}`,
      '-c',
      'max_connections=40',
      '-c',
      'shared_buffers=64MB',
    ])
  } finally {
    await rm(env, { force: true })
  }
  let ready = false
  for (let i = 0; i < 80; i++) {
    try {
      const probe = projectAdmin(p)
      try {
        await probe`select 1`
      } finally {
        await probe.end()
      }
      ready = true
      break
    } catch {
      await new Promise((r) => setTimeout(r, 300))
    }
  }
  if (!ready) throw Error('Restore database did not become ready')
  const db = projectAdmin(p)
  try {
    const roles = rolesSchema.parse(
      JSON.parse(await readFile(backupPath(b.storage_key, 'roles.json'), 'utf8'))
    )
    for (const r of roles.roles) {
      const [present] = await db`select 1 from pg_roles where rolname=${r.name}`
      if (!present) await db`create role ${db(r.name)}`
      const [q] =
        await db`select format('alter role %I nosuperuser nocreatedb %s %s %s %s connection limit %s password %L',${r.name}::text,${r.login ? 'LOGIN' : 'NOLOGIN'}::text,${r.inherit ? 'INHERIT' : 'NOINHERIT'}::text,${r.createrole ? 'CREATEROLE' : 'NOCREATEROLE'}::text,${r.bypassrls ? 'BYPASSRLS' : 'NOBYPASSRLS'}::text,${r.connectionLimit}::int,${r.password}::text) as query`
      await db.unsafe(q.query)
    }
    for (const r of roles.grants) await db`grant ${db(r.role)} to ${db(r.member)}`
    // A restored project's service credentials remain those of its current runtime, including clones.
    const [passwords] =
      await db`select format('alter role postgres login nosuperuser createdb password %L; alter role authenticator login nosuperuser password %L;',${secret.password}::text,${secret.authenticatorPassword}::text) as query`
    await db.unsafe(passwords.query).simple()
  } finally {
    await db.end()
  }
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
    '-e',
    'PGOPTIONS=-c event_triggers=off -c statement_timeout=25000',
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
  const verify = projectAdmin(p)
  try {
    const [directory] = await verify`select current_setting('data_directory') as path`
    if (directory.path !== `/var/lib/postgresql/data/restore-${j.id}`)
      throw Error('Restore runtime selected the wrong data directory')
    await verify`alter role postgres nocreatedb`
    await verify`select count(*) from pg_class`
  } finally {
    await verify.end()
  }
  // This lineage marker precedes reopening endpoints. Recovery after cutover must preserve new writes.
  await sql.begin(async (tx) => {
    await tx`update openstead.projects set runtime_secrets=${restoredSecrets} where ref=${p.ref}`
    await tx`update openstead.project_backup_restores set phase='active' where id=${j.id}`
  })
  await startBackupServices({ ...p, runtime_secrets: restoredSecrets })
}
async function finishRestore(p: RuntimeProject, j: Restore) {
  await sql.begin(async (tx) => {
    await tx`update openstead.project_backup_restores set status='succeeded',finished_at=now(),error=null where id=${j.id}`
    await tx`update openstead.projects set status='ACTIVE_HEALTHY',provisioning_step='Ready',initialization_error=null,updated_at=now() where ref=${p.ref}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${j.actor_id},${p.organization_id},'project.backup_restored',${tx.json({ project_ref: p.ref, backup_id: j.backup_id, source_ref: j.source_ref, recovery_target: j.recovery_target?.toISOString() ?? null })})`
  })
  const old = `openstead-project-${p.ref}-db-before-restore-${j.id}`
  if (await exists(old)) await docker(['rm', '-v', old])
}
let running = false
export async function runProjectBackups() {
  if (running || runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker') return
  running = true
  const lock = await sql.reserve()
  let owns = false
  try {
    const [claimed] = await lock`select pg_try_advisory_lock(714015) as acquired`
    owns = claimed.acquired
    if (!owns) return
    await sql`delete from openstead.backup_download_tickets where expires_at<now()`
    await sql`insert into openstead.project_backups(project_ref) select p.ref from openstead.projects p where p.status='ACTIVE_HEALTHY' and ${runtimeProjectScope('p.ref')} and not p.high_availability and not exists(select 1 from openstead.project_backups b where b.project_ref=p.ref and (b.status='PENDING' or (b.status='COMPLETED' and b.created_at>=date_trunc('day',now() at time zone 'UTC') at time zone 'UTC') or b.created_at>now()-interval '5 minutes')) and (select count(*) from openstead.project_backups b where b.project_ref=p.ref and b.created_at>now()-interval '1 day')<3 on conflict do nothing`
    const [job] = await sql<
      Restore[]
    >`select * from openstead.project_backup_restores where status='pending' and ${runtimeProjectScope('source_ref')} and ${runtimeProjectScope('target_ref')} order by created_at limit 1`
    if (job) {
      const [p] = await sql<
        RuntimeProject[]
      >`select * from openstead.projects where ref=${job.target_ref}`
      if (p.status === 'COMING_UP') return
      try {
        if (p.status === 'INIT_FAILED') throw Error('Target project initialization failed')
        if (job.phase === 'active') await startBackupServices(p)
        else {
          if (job.phase !== 'queued') throw Error('Restore was interrupted')
          if (job.pitr_epoch && job.recovery_target)
            await (
              await import('./project-pitr-worker.ts')
            ).restorePitr(p, {
              ...job,
              pitr_epoch: job.pitr_epoch,
              recovery_target: job.recovery_target,
            })
          else {
            const [b] = await sql<
              Backup[]
            >`select * from openstead.project_backups where id=${job.backup_id} and status='COMPLETED'`
            if (!b) throw Error('The selected backup is unavailable')
            await restore(p, job, b)
          }
        }
        await finishRestore(p, job)
      } catch {
        const [current] =
          await sql`select phase from openstead.project_backup_restores where id=${job.id}`
        let healthy = false,
          cutover = current.phase === 'active'
        try {
          if (cutover) await startBackupServices(p)
          else await recover(p, job)
          healthy = true
        } catch {}
        if (cutover && healthy) await finishRestore(p, job)
        else
          await sql.begin(async (tx) => {
            if (job.pitr_epoch)
              await tx`update openstead.project_pitr set error='The selected recovery could not complete. The previous database is retained. Choose another archived time and retry.' where project_ref=${p.ref}`
            await tx`update openstead.project_backup_restores set status='failed',finished_at=now(),error='Restore failed. The previous database is retained. Retry from Backups after checking the selected backup.' where id=${job.id}`
            await tx`update openstead.projects set status=${job.pitr_epoch && healthy ? 'ACTIVE_HEALTHY' : 'RESTORE_FAILED'},provisioning_step='Restore failed',initialization_error='Restore failed. The previous database is retained. Retry from Backups.',updated_at=now() where ref=${p.ref} and status<>'INIT_FAILED'`
          })
      }
      return
    }
    const [b] = await sql<
      Backup[]
    >`select * from openstead.project_backups where status='PENDING' and ${runtimeProjectScope('project_ref')} order by created_at limit 1`
    if (b) {
      const [p] = await sql<
        RuntimeProject[]
      >`select * from openstead.projects where ref=${b.project_ref}`
      try {
        if (p.status !== 'ACTIVE_HEALTHY')
          throw Error('The project must be active. Resume it and create a backup.')
        await takeBackup(p, b)
      } catch {
        await sql`update openstead.project_backups set status='FAILED',error='Backup failed. Check project readiness and create another backup.',finished_at=now() where id=${b.id}`
        await rm(join(backupDirectory, b.storage_key), { recursive: true, force: true })
      }
    }
    const expired =
      await sql`select * from openstead.project_backups b where ${runtimeProjectScope('b.project_ref')} and b.status in ('COMPLETED','FAILED') and b.created_at<now()-interval '7 days' and not exists(select 1 from openstead.project_backup_restores r where r.backup_id=b.id and r.status='pending')`
    for (const b of expired) {
      await rm(join(backupDirectory, b.storage_key), { recursive: true, force: true })
      await sql`update openstead.project_backups set status='REMOVED' where id=${b.id}`
    }
  } finally {
    if (owns) await lock`select pg_advisory_unlock(714015)`
    lock.release()
    running = false
  }
}
