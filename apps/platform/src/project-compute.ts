import { runtimeProjectScope } from './runtime-project-scope.ts'
import {
  listReplicaRecords,
  ownedReplicaContainers,
  replicaPorts,
} from './project-replica-runtime.ts'
import type { TransactionSql } from 'postgres'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { docker, runtimePorts, runtimeSettings, type RuntimeProject } from './project-runtime.ts'
import { COMPUTE_SIZES, sizeSchema, type ComputeSize } from './project-compute-catalog.ts'
export function computeAddons(size: string = 'nano') {
  return {
    selected_addons: [
      {
        type: 'compute_instance',
        variant: {
          identifier: 'ci_' + size,
          name: size,
          price: 0,
          price_interval: 'monthly',
          price_type: 'usage',
        },
      },
    ],
    available_addons: [
      {
        type: 'compute_instance',
        variants: Object.entries(COMPUTE_SIZES).map(([name, s]) => ({
          identifier: 'ci_' + name,
          name: name === 'nano' ? 'Nano' : 'Micro',
          price_description: 'Local runtime: $0/month; no payment is collected',
          price: 0,
          price_interval: 'monthly',
          price_type: 'usage',
          meta: {
            cpu_cores: s.cpus,
            memory_gb: s.memory / 1024 ** 3,
            supported_cloud_providers: ['OPENSTEAD'],
            connections_direct: 40,
          },
        })),
      },
    ],
  }
}
export async function assertComputeCapacity(
  size: ComputeSize,
  ref: string,
  db: typeof sql | TransactionSql = sql,
  nodes = 1
) {
  const total = Number(await docker(['info', '--format', '{{.MemTotal}}']))
  const projects =
    await db`select p.ref,p.compute_size,p.high_availability,(select target_size from openstead.project_compute_jobs j where j.project_ref=p.ref and j.status='pending' limit 1) as target_size , (select count(*)::int from openstead.project_replicas r where r.project_ref=p.ref and r.status not in ('REMOVED','INIT_READ_REPLICA_FAILED')) as replicas from openstead.projects p where p.ref<>${ref} and ${runtimeProjectScope('p.ref')} and p.status not in ('REMOVED','INIT_FAILED','INACTIVE')`
  const reserved = projects.reduce(
    (sum, p) =>
      sum +
      (COMPUTE_SIZES[sizeSchema.parse(p.target_size ?? p.compute_size)].memory +
        128 * 1024 * 1024) *
        (p.high_availability ? 3 : 1 + p.replicas),
    0
  )
  const [children] =
    await db`select count(*)::int as count from openstead.project_replicas where project_ref=${ref} and status not in ('REMOVED','INIT_READ_REPLICA_FAILED')`
  if (
    !Number.isFinite(total) ||
    (COMPUTE_SIZES[size].memory + 128 * 1024 * 1024) * (nodes + children.count) + reserved >
      total - 1024 ** 3
  )
    throw new HTTPException(409, {
      message:
        'This runtime does not have enough capacity for that size. No change or charge was made.',
    })
}
export const projectCompute = new Hono<Env>()
projectCompute.post('/platform/projects/:ref/billing/addons', authenticate, async (c) => {
  if (runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker')
    throw new HTTPException(503, {
      message: 'Compute resizing is not configured for this runtime.',
    })
  const body = z
    .object({
      addon_type: z.literal('compute_instance'),
      addon_variant: z.enum(['ci_nano', 'ci_micro']),
    })
    .strict()
    .parse(await c.req.json())
  const p = await projectAccess(c.get('account').id, c.req.param('ref'), true)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (p.high_availability)
    throw new HTTPException(409, {
      message: 'Compute resizing is unavailable for this fixed-size Multigres test cluster.',
    })
  const target = sizeSchema.parse(body.addon_variant.slice(3))
  const result = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(714014)`
    const [current] =
      await tx`select p.*,m.role,o.mfa_enforced from openstead.projects p join openstead.memberships m on m.organization_id=p.organization_id join openstead.organizations o on o.id=p.organization_id where p.ref=${p.ref} and m.user_id=${c.get('account').id} for update of p,m,o`
    if (
      !current ||
      !['owner', 'administrator'].includes(current.role) ||
      current.organization_id !== p.organization_id
    )
      throw new HTTPException(403, {
        message: 'Your project access changed. Refresh and try again.',
      })
    if (current.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    const [pending] =
      await tx`select * from openstead.project_compute_jobs where project_ref=${p.ref} and status='pending'`
    if (pending) {
      if (pending.target_size === target) return pending
      throw new HTTPException(409, { message: 'A compute resize is already running.' })
    }
    const [replicaOperation] =
      await tx`select 1 from openstead.project_replicas where project_ref=${p.ref} and operation is not null limit 1`
    if (replicaOperation)
      throw new HTTPException(409, { message: 'Wait for the replica operation to finish.' })
    if (current.status !== 'ACTIVE_HEALTHY' || !current.runtime_secrets)
      throw new HTTPException(409, {
        message: 'Resume the project and wait for other operations before resizing.',
      })
    if (current.compute_size === target) return { status: 'succeeded', target_size: target }
    await assertComputeCapacity(target, p.ref, tx)
    const previous = sizeSchema.parse(current.compute_size)
    if (COMPUTE_SIZES[target].memory < COMPUTE_SIZES[previous].memory) {
      const usage = parseFloat(
        await docker([
          'stats',
          '--no-stream',
          '--format',
          '{{.MemPerc}}',
          'openstead-project-' + p.ref + '-db',
        ])
      )
      if (
        !Number.isFinite(usage) ||
        (usage / 100) * COMPUTE_SIZES[previous].memory > COMPUTE_SIZES[target].memory * 0.8
      )
        throw new HTTPException(409, {
          message:
            'Current memory usage is too high for this smaller size. Reduce the workload and retry. No change was made.',
        })
    }
    const [job] =
      await tx`insert into openstead.project_compute_jobs(project_ref,previous_size,target_size,actor_id) values(${p.ref},${current.compute_size},${target},${c.get('account').id}) returning *`
    await tx`update openstead.projects set status='RESIZING',provisioning_step='Compute resize queued',initialization_error=null where ref=${p.ref}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.compute_resize_requested',${tx.json({ project_ref: p.ref, from: current.compute_size, to: target })})`
    return job
  })
  return c.json(
    { operation_id: result.id ?? null, status: result.status },
    result.status === 'pending' ? 202 : 200
  )
})
async function apply(ref: string, size: ComputeSize) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  const s = COMPUTE_SIZES[size],
    base = 'openstead-project-' + ref
  const children = await ownedReplicaContainers(ref)
  if (children.length)
    await sql`update openstead.project_replicas set status='RESTARTING' where project_ref=${ref} and status in ('ACTIVE_HEALTHY','ACTIVE_UNHEALTHY')`
  if (children.length) await docker(['stop', '--time', '5', ...children])
  await docker(['stop', '--time', '5', base + '-rest', base + '-db'])
  await docker([
    'update',
    '--memory',
    String(s.memory),
    '--memory-swap',
    String(s.memory * 2),
    '--cpus',
    String(s.cpus),
    '--pids-limit',
    '128',
    base + '-db',
  ])
  for (const r of await listReplicaRecords(ref)) {
    if (r.status === 'INIT_READ_REPLICA_FAILED') continue
    await docker([
      'update',
      '--memory',
      String(s.memory),
      '--memory-swap',
      String(s.memory * 2),
      '--cpus',
      String(s.cpus),
      '--pids-limit',
      '128',
      'openstead-project-' + r.identifier + '-db',
    ])
  }
  await docker(['start', base + '-db', base + '-rest'])
  if (children.length) {
    await docker(['start', ...children])
    for (const r of await listReplicaRecords(ref)) {
      if (r.status === 'INIT_READ_REPLICA_FAILED') continue
      const ports = await replicaPorts(r.identifier)
      await sql`update openstead.project_replicas set db_port=${ports.dbPort},rest_port=${ports.restPort} where identifier=${r.identifier}`
    }
  }
  const ports = await runtimePorts(ref)
  for (let i = 0; i < 40; i++) {
    try {
      if (
        (
          await fetch('http://127.0.0.1:' + ports.restPort + '/', {
            signal: AbortSignal.timeout(1000),
          })
        ).ok
      ) {
        const quota = z
          .object({ Memory: z.number(), NanoCpus: z.number() })
          .parse(
            JSON.parse(await docker(['inspect', '--format', '{{json .HostConfig}}', base + '-db']))
          )
        if (quota.Memory !== s.memory || quota.NanoCpus !== s.cpus * 1e9)
          throw Error('Quota verification failed')
        return ports
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250))
  }
  throw Error('Runtime readiness deadline')
}
let running = false
export async function runComputeResizing() {
  if (running) return
  running = true
  let reserved: Awaited<ReturnType<typeof sql.reserve>> | undefined,
    locked = false
  try {
    reserved = await sql.reserve()
    const [lock] = await reserved`select pg_try_advisory_lock(714015) as locked`
    locked = lock.locked
    if (!locked) return
    const [job] =
      await sql`select * from openstead.project_compute_jobs where status='pending' and ${runtimeProjectScope('project_ref')} order by created_at limit 1`
    if (!job) return
    const [p] = await sql<
      RuntimeProject[]
    >`select * from openstead.projects where ref=${job.project_ref}`
    try {
      const ports = await apply(p.ref, sizeSchema.parse(job.target_size))
      await sql.begin(async (tx) => {
        await tx`update openstead.projects set compute_size=${job.target_size},status='ACTIVE_HEALTHY',provisioning_step='Compute resize complete',db_port=${ports.dbPort},rest_port=${ports.restPort},updated_at=now(),initialization_error=null where ref=${p.ref}`
        await tx`update openstead.project_compute_jobs set status='succeeded',finished_at=now() where id=${job.id}`
        await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${job.actor_id},${p.organization_id},'project.compute_resize_completed',${tx.json({ project_ref: p.ref, from: job.previous_size, to: job.target_size })})`
      })
    } catch {
      let recovered = false
      try {
        const ports = await apply(p.ref, sizeSchema.parse(job.previous_size))
        await sql`update openstead.projects set db_port=${ports.dbPort},rest_port=${ports.restPort} where ref=${p.ref}`
        recovered = true
      } catch {}
      const message = recovered
        ? 'Compute resize failed. The previous size was restored. Retry the change.'
        : 'Compute resize failed and recovery requires attention. Restart the project before retrying.'
      await sql.begin(async (tx) => {
        await tx`update openstead.projects set status=${recovered ? 'ACTIVE_HEALTHY' : 'ACTIVE_UNHEALTHY'},initialization_error=${message},provisioning_step='Compute resize failed',updated_at=now() where ref=${p.ref}`
        await tx`update openstead.project_compute_jobs set status='failed',error=${message},finished_at=now() where id=${job.id}`
        await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${job.actor_id},${p.organization_id},'project.compute_resize_failed',${tx.json({ project_ref: p.ref, recovered })})`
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
