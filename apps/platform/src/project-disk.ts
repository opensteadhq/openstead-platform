import { runtimeProjectScope } from './runtime-project-scope.ts'
import { growReplicaDisks } from './project-replica-runtime.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import {
  blockStorageEnabled,
  diskSizeSchema,
  growProjectDisk,
  readProjectDisk,
} from './project-block-storage.ts'

export const projectDisk = new Hono<Env>()
projectDisk.use('/platform/projects/:ref/disk*', authenticate)
async function access(c: import('hono').Context<Env>, write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (!blockStorageEnabled)
    throw new HTTPException(503, { message: 'Block disk management is not configured.' })
  if (p.high_availability)
    throw new HTTPException(409, {
      message: 'Disk resizing is unavailable for this fixed-size cluster.',
    })
  return p
}
projectDisk.get('/platform/projects/:ref/disk', async (c) => {
  const p = await access(c)
  const [disk] = await sql`select * from openstead.project_disks where project_ref=${p.ref}`
  if (!disk)
    throw new HTTPException(409, {
      message:
        'This project uses a legacy data volume. Create a project with block storage to resize its disk.',
    })
  const [job] =
    await sql`select id,status,target_size,error from openstead.project_disk_jobs where project_ref=${p.ref} order by created_at desc limit 1`
  return c.json({
    attributes: { type: 'gp3', size_gb: disk.size_gb, iops: 0, throughput_mbps: 0 },
    last_modified_at: disk.last_modified_at,
    operation: job ?? null,
    capabilities: {
      min_size_gb: 1,
      max_size_gb: 4,
      grow_only: true,
      performance_tuning: false,
      monthly_price: 0,
      provider: 'localstack',
    },
  })
})
projectDisk.get('/platform/projects/:ref/disk/util', async (c) => {
  const p = await access(c)
  if (p.status !== 'ACTIVE_HEALTHY')
    throw new HTTPException(409, {
      message: 'Resume the project and wait for operations to finish before reading disk usage.',
    })
  try {
    const disk = await readProjectDisk(p.ref)
    return c.json({
      metrics: {
        fs_size_bytes: disk.capacity,
        fs_used_bytes: disk.used,
        fs_avail_bytes: disk.available,
        device_size_bytes: disk.deviceBytes,
      },
      timestamp: new Date().toISOString(),
    })
  } catch (e) {
    if (e instanceof HTTPException) throw e
    throw new HTTPException(503, {
      message: 'Filesystem usage is unavailable. Retry after checking runtime availability.',
    })
  }
})
projectDisk.post('/platform/projects/:ref/disk', async (c) => {
  const p = await access(c, true)
  const body = z
    .object({
      attributes: z
        .object({
          type: z.literal('gp3'),
          size_gb: diskSizeSchema,
          iops: z.literal(0),
          throughput_mbps: z.literal(0),
        })
        .strict(),
    })
    .strict()
    .parse(await c.req.json())
  const target = body.attributes.size_gb
  const job = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(714014)`
    const [current] =
      await tx`select p.*,m.role,o.mfa_enforced from openstead.projects p join openstead.memberships m on m.organization_id=p.organization_id join openstead.organizations o on o.id=p.organization_id where p.ref=${p.ref} and m.user_id=${c.get('account').id} for update of p,m,o`
    if (
      !current ||
      !['owner', 'administrator'].includes(current.role) ||
      current.organization_id !== p.organization_id
    )
      throw new HTTPException(403, { message: 'Your access changed. Refresh and try again.' })
    if (current.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    const [disk] =
      await tx`select * from openstead.project_disks where project_ref=${p.ref} for update`
    if (!disk)
      throw new HTTPException(409, { message: 'This data volume does not support disk resizing.' })
    if (target < disk.size_gb)
      throw new HTTPException(400, {
        message: 'Disk size cannot be reduced. Choose the current size or a larger size.',
      })
    const [pending] =
      await tx`select * from openstead.project_disk_jobs where project_ref=${p.ref} and status='pending'`
    if (pending) {
      if (pending.target_size === target) return pending
      throw new HTTPException(409, { message: 'A disk resize is already running.' })
    }
    const [replicaOperation] =
      await tx`select 1 from openstead.project_replicas where project_ref=${p.ref} and operation is not null limit 1`
    if (replicaOperation)
      throw new HTTPException(409, { message: 'Wait for the replica operation to finish.' })
    if (current.status !== 'ACTIVE_HEALTHY')
      throw new HTTPException(409, {
        message: 'Resume the project and wait for other operations before resizing.',
      })
    if (target === disk.size_gb) return { id: null, status: 'succeeded' }
    const [created] =
      await tx`insert into openstead.project_disk_jobs(project_ref,target_size,actor_id) values(${p.ref},${target},${c.get('account').id}) returning *`
    await tx`update openstead.projects set status='RESIZING',initialization_error=null,provisioning_step='Growing disk filesystem',updated_at=now() where ref=${p.ref}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.disk_resize_requested',${tx.json({ project_ref: p.ref, from: disk.size_gb, to: target })})`
    return created
  })
  return c.json({ operation_id: job.id, status: job.status }, job.status === 'pending' ? 202 : 200)
})
let running = false
export async function runDiskResizing() {
  if (running || !blockStorageEnabled) return
  running = true
  let reserved: Awaited<ReturnType<typeof sql.reserve>> | undefined,
    locked = false
  try {
    reserved = await sql.reserve()
    const [lock] = await reserved`select pg_try_advisory_lock(714015) as locked`
    locked = lock.locked
    if (!locked) return
    const [job] =
      await sql`select j.*,p.organization_id from openstead.project_disk_jobs j join openstead.projects p on p.ref=j.project_ref where j.status='pending' and ${runtimeProjectScope('j.project_ref')} order by j.created_at limit 1`
    if (!job) return
    try {
      await growProjectDisk(job.project_ref, job.target_size)
      await growReplicaDisks(job.project_ref, job.target_size)
      await sql.begin(async (tx) => {
        await tx`update openstead.project_disks set size_gb=${job.target_size},last_modified_at=now() where project_ref=${job.project_ref}`
        await tx`update openstead.project_disk_jobs set status='succeeded',finished_at=now(),error=null where id=${job.id}`
        await tx`update openstead.projects set status='ACTIVE_HEALTHY',initialization_error=null,provisioning_step='Disk resize complete',updated_at=now() where ref=${job.project_ref}`
        await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${job.actor_id},${job.organization_id},'project.disk_resize_completed',${tx.json({ project_ref: job.project_ref, size_gb: job.target_size })})`
      })
    } catch {
      // Growth is irreversible. Keep the requested size retryable, never claim rollback or shrink.
      const message =
        'Disk growth could not be verified. Existing data was not reformatted. Retry the same size after checking runtime availability.'
      let healthy = false
      try {
        await readProjectDisk(job.project_ref)
        healthy = true
      } catch {}
      await sql.begin(async (tx) => {
        await tx`update openstead.project_disk_jobs set status='failed',error=${message},finished_at=now() where id=${job.id}`
        await tx`update openstead.projects set status=${healthy ? 'ACTIVE_HEALTHY' : 'ACTIVE_UNHEALTHY'},initialization_error=${message},provisioning_step='Disk resize failed',updated_at=now() where ref=${job.project_ref}`
        await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${job.actor_id},${job.organization_id},'project.disk_resize_failed',${tx.json({ project_ref: job.project_ref })})`
      })
    }
  } finally {
    try {
      if (locked && reserved) await reserved`select pg_advisory_unlock(714015)`
    } finally {
      reserved?.release()
      running = false
    }
  }
}
