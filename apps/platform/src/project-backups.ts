import { runtimeProjectScope } from './runtime-project-scope.ts'
import { productionNetwork } from './production-network.ts'
import { pitrInfo } from './project-pitr.ts'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { config } from './config.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess, createProject } from './projects.ts'
import { runtimeSettings } from './project-runtime.ts'
import { backupPath, verifyBackup } from './project-backup-storage.ts'

export const projectBackups = new Hono<Env>()
const idSchema = z.object({ id: z.number().int().positive() }).strict()
async function access(c: Parameters<typeof authenticate>[0], write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  return p
}
async function ready(p: Awaited<ReturnType<typeof projectAccess>>, allowFailed = false) {
  if (runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker')
    throw new HTTPException(503, {
      message: 'Backups are not configured. Contact the Openstead operator.',
    })
  if (
    !['ACTIVE_HEALTHY', ...(allowFailed ? ['RESTORE_FAILED'] : [])].includes(p.status) ||
    p.high_availability
  )
    throw new HTTPException(409, {
      message: 'Use an active standard project for backups and restores.',
    })
  const replicas =
    await sql`select 1 from openstead.project_replicas where project_ref=${p.ref} and status<>'REMOVED'`
  if (replicas.length)
    throw new HTTPException(409, {
      message: 'Remove read replicas before restoring this database.',
    })
}
async function backupList(p: Awaited<ReturnType<typeof projectAccess>>) {
  const rows =
    await sql`select id,status,created_at from openstead.project_backups where project_ref=${p.ref} and status<>'REMOVED' order by created_at desc limit 40`
  const recovery = await pitrInfo(p.ref)
  return {
    region: p.region,
    walg_enabled: false,
    pitr_enabled: recovery.enabled,
    backups: rows.map((b) => ({
      id: Number(b.id),
      project_id: Number(p.id),
      status: b.status,
      inserted_at: b.created_at.toISOString(),
      isPhysicalBackup: false,
    })),
    physicalBackupData: {
      earliestPhysicalBackupDateUnix: recovery.earliest,
      latestPhysicalBackupDateUnix: recovery.latest,
    },
  }
}
projectBackups.get('/platform/database/:ref/backups', authenticate, async (c) =>
  c.json(await backupList(await access(c)))
)
projectBackups.get(
  '/platform/database/:ref/backups/downloadable-backups',
  authenticate,
  async (c) => {
    const data = await backupList(await access(c))
    return c.json({ status: 'ok', backups: data.backups.filter((b) => b.status === 'COMPLETED') })
  }
)
projectBackups.post('/platform/database/:ref/backups', authenticate, async (c) => {
  const p = await access(c, true)
  await ready(p)
  const b = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(714014)`
    const [current] =
      await tx`select p.status,m.role,o.mfa_enforced from openstead.projects p join openstead.memberships m on m.organization_id=p.organization_id join openstead.organizations o on o.id=p.organization_id where p.ref=${p.ref} and m.user_id=${c.get('account').id} for update of p,m,o`
    if (
      !current ||
      !['owner', 'administrator'].includes(current.role) ||
      (current.mfa_enforced && !c.get('mfaVerified'))
    )
      throw new HTTPException(403, { message: 'Your access changed. Refresh and try again.' })
    if (current.status !== 'ACTIVE_HEALTHY')
      throw new HTTPException(409, { message: 'Wait for the current project operation to finish.' })
    const [pending] =
      await tx`select id from openstead.project_backups where project_ref=${p.ref} and status='PENDING'`
    if (pending) return pending
    const [count] =
      await tx`select count(*)::int as count from openstead.project_backups where project_ref=${p.ref} and status<>'REMOVED'`
    if (count.count >= 32)
      throw new HTTPException(409, {
        message:
          'The development backup limit is reached. Wait for the seven-day retention cleanup.',
      })
    const [b] =
      await tx`insert into openstead.project_backups(project_ref,kind) values(${p.ref},'manual') returning id`
    return b
  })
  return c.json({ id: Number(b.id) }, 202)
})
projectBackups.post('/platform/database/:ref/backups/restore', authenticate, async (c) => {
  const p = await access(c, true),
    body = idSchema.parse(await c.req.json())
  await ready(p, true)
  const job = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(714014)`
    const [current] =
      await tx`select p.status,m.role,o.mfa_enforced from openstead.projects p join openstead.memberships m on m.organization_id=p.organization_id join openstead.organizations o on o.id=p.organization_id where p.ref=${p.ref} and m.user_id=${c.get('account').id} for update of p,m,o`
    if (
      !current ||
      !['owner', 'administrator'].includes(current.role) ||
      (current.mfa_enforced && !c.get('mfaVerified'))
    )
      throw new HTTPException(403, { message: 'Your access changed. Refresh and try again.' })
    if (!['ACTIVE_HEALTHY', 'RESTORE_FAILED'].includes(current.status))
      throw new HTTPException(409, { message: 'Wait for the current project operation to finish.' })
    const pitr =
      await tx`select 1 from openstead.project_pitr where project_ref=${p.ref} and state in ('ready','enabling','disabling')`
    if (pitr.length)
      throw new HTTPException(409, {
        message: 'Disable point-in-time recovery before restoring a scheduled backup.',
      })
    const [b] =
      await tx`select * from openstead.project_backups where id=${body.id} and project_ref=${p.ref} and status='COMPLETED'`
    if (!b)
      throw new HTTPException(404, {
        message: 'Completed backup not found. Refresh the backup list.',
      })
    const [job] =
      await tx`insert into openstead.project_backup_restores(backup_id,source_ref,target_ref,actor_id) values(${b.id},${p.ref},${p.ref},${c.get('account').id}) returning id`
    await tx`update openstead.projects set status='RESTORING',provisioning_step='Preparing database restore',updated_at=now() where ref=${p.ref}`
    return job
  })
  return c.json({ ref: p.ref, tracking_id: job.id }, 202)
})
projectBackups.post('/platform/database/:ref/backups/download', authenticate, async (c) => {
  const p = await access(c, true),
    body = idSchema.parse(await c.req.json())
  const [b] =
    await sql`select storage_key from openstead.project_backups where id=${body.id} and project_ref=${p.ref} and status='COMPLETED'`
  if (!b) throw new HTTPException(404, { message: 'Completed backup not found.' })
  await verifyBackup(b.storage_key)
  const token = randomBytes(32).toString('hex'),
    hash = createHash('sha256').update(token).digest('hex')
  await sql`insert into openstead.backup_download_tickets(hash,backup_id,user_id,mfa_verified,expires_at) values(${hash},${body.id},${c.get('account').id},${c.get('mfaVerified') ?? false},now()+interval '2 minutes')`
  c.header('Cache-Control', 'no-store')
  return c.json({
    fileUrl: new URL(
      '/platform/backup-downloads/' + token,
      productionNetwork.OPENSTEAD_PUBLIC_API_URL
    ).href,
  })
})
projectBackups.get('/platform/backup-downloads/:ticket', async (c) => {
  const token = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(c.req.param('ticket')),
    hash = createHash('sha256').update(token).digest('hex')
  const [t] =
    await sql`delete from openstead.backup_download_tickets where hash=${hash} and expires_at>now() and exists(select 1 from openstead.project_backups b where b.id=backup_download_tickets.backup_id and ${runtimeProjectScope('b.project_ref')}) returning *`
  if (!t)
    throw new HTTPException(404, {
      message: 'Download expired. Request a new download from Backups.',
    })
  const [b] =
    await sql`select b.storage_key,b.project_ref from openstead.project_backups b join openstead.projects p on p.ref=b.project_ref join openstead.memberships m on m.organization_id=p.organization_id join openstead.organizations o on o.id=p.organization_id where b.id=${t.backup_id} and b.status='COMPLETED' and p.status<>'REMOVED' and m.user_id=${t.user_id} and m.role in ('owner','administrator') and (not o.mfa_enforced or ${t.mfa_verified})`
  if (!b)
    throw new HTTPException(404, { message: 'Backup is no longer available to this account.' })
  await verifyBackup(b.storage_key)
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  c.header('Content-Type', 'application/octet-stream')
  c.header(
    'Content-Disposition',
    `attachment; filename="openstead-${b.project_ref}-${t.backup_id}.dump"`
  )
  return c.body(
    Readable.toWeb(createReadStream(backupPath(b.storage_key))) as ReadableStream<Uint8Array>
  )
})
projectBackups.get('/platform/database/:ref/clone', authenticate, async (c) => {
  const p = await access(c)
  const data = await backupList(p)
  return c.json({
    ...data,
    pitr_enabled: false,
    backups: data.backups.filter((b) => b.status === 'COMPLETED'),
    target_compute_size: 'nano',
    target_volume_size_gb: 1,
  })
})
projectBackups.get('/platform/database/:ref/clone/status', authenticate, async (c) => {
  const p = await access(c)
  const rows =
    await sql`select r.*,p.id as target_id,p.name,p.status as project_status from openstead.project_backup_restores r join openstead.projects p on p.ref=r.target_ref where r.source_ref=${p.ref} and r.target_ref<>r.source_ref order by r.created_at desc limit 100`
  return c.json({
    id: Number(p.id),
    ref: p.ref,
    clones: rows.map((r) => ({
      project_id: Number(p.id),
      inserted_at: r.created_at.toISOString(),
      updated_at: (r.finished_at ?? r.created_at).toISOString(),
      target_project_id: Number(r.target_id),
      target_project: { ref: r.target_ref, name: r.name },
      status:
        r.project_status === 'REMOVED'
          ? 'REMOVED'
          : r.status === 'pending'
            ? 'IN_PROGRESS'
            : r.status === 'succeeded'
              ? 'COMPLETED'
              : 'FAILED',
    })),
  })
})
projectBackups.post('/platform/database/:ref/clone', authenticate, async (c) => {
  const p = await access(c, true)
  await ready(p)
  const body = z
    .object({
      cloneBackupId: z.number().int().positive(),
      newProjectName: z.string().trim().min(3).max(64),
      newDbPass: z
        .string()
        .min(12)
        .max(128)
        .regex(/^[^\r\n\0]+$/),
    })
    .strict()
    .parse(await c.req.json())
  const grant = c.get('tokenGrant')
  if (grant && !grant.permissions.includes('organization_projects_create'))
    throw new HTTPException(403, {
      message: 'This token also needs permission to create organization projects.',
    })
  const [b] =
    await sql`select * from openstead.project_backups where id=${body.cloneBackupId} and project_ref=${p.ref} and status='COMPLETED'`
  if (!b) throw new HTTPException(404, { message: 'Completed backup not found.' })
  const manifest = await verifyBackup(b.storage_key)
  const lock = await sql.reserve()
  let acquired = false
  try {
    const [result] = await lock`select pg_try_advisory_lock(714015) as acquired`
    acquired = result.acquired
    if (!acquired)
      throw new HTTPException(409, {
        message: 'Another project operation is running. Wait a moment and try again.',
      })
    const target = await createProject(c, {
      organization_slug: p.slug,
      name: body.newProjectName,
      db_pass: body.newDbPass,
      cloud_provider: 'AWS',
      db_region: 'local',
    })
    try {
      await sql.begin(async (tx) => {
        await tx`update openstead.projects set postgres_version=${manifest.postgresVersion} where ref=${target.ref}`
        await tx`insert into openstead.project_backup_restores(backup_id,source_ref,target_ref,actor_id) values(${b.id},${p.ref},${target.ref},${c.get('account').id})`
      })
    } catch (error) {
      // The provisioner shares the held worker lock, so this queued target has no runtime yet.
      await sql`delete from openstead.projects where ref=${target.ref} and status='COMING_UP'`
      throw error
    }
    return c.json(
      {
        source_project_ref: p.ref,
        target_project_ref: target.ref,
        target_instance_size: 'nano',
        target_disk_size_gb: 1,
      },
      202
    )
  } finally {
    if (acquired) await lock`select pg_advisory_unlock(714015)`
    lock.release()
  }
})
