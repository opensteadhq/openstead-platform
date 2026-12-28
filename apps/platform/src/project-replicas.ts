import { randomBytes } from 'node:crypto'
import { addonRates } from './project-addon-pricing.ts'
import { productionNetwork } from './production-network.ts'
import { runtimeProjectScope } from './runtime-project-scope.ts'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { acceptAddon } from './project-addon-billing.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { blockStorageEnabled } from './project-block-storage.ts'
import { docker, runtimeSettings } from './project-runtime.ts'
import { COMPUTE_SIZES, sizeSchema } from './project-compute-catalog.ts'
import { listReplicaRecords, measureReplicaLag } from './project-replica-runtime.ts'
export const projectReplicas = new Hono<Env>()
async function access(c: Context<Env>, write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  return p
}
export async function assertReplicaCapacity(
  ref: string,
  size: string,
  db: typeof sql | import('postgres').TransactionSql = sql
) {
  const total = Number(await docker(['info', '--format', '{{.MemTotal}}']))
  const projects =
    await db`select p.ref,p.compute_size,p.high_availability,coalesce((select j.target_size from openstead.project_compute_jobs j where j.project_ref=p.ref and j.status='pending' limit 1),p.compute_size) as desired,(select count(*)::int from openstead.project_replicas r where r.project_ref=p.ref and r.status not in ('REMOVED','INIT_READ_REPLICA_FAILED')) as replicas from openstead.projects p where ${runtimeProjectScope('p.ref')} and p.status not in ('REMOVED','INIT_FAILED','INACTIVE')`
  const allocated = projects.reduce(
    (sum, p) =>
      sum +
      (COMPUTE_SIZES[sizeSchema.parse(p.desired)].memory + 128 * 1024 ** 2) *
        (p.high_availability ? 3 : 1 + p.replicas),
    0
  )
  if (
    !Number.isFinite(total) ||
    allocated + COMPUTE_SIZES[sizeSchema.parse(size)].memory + 128 * 1024 ** 2 > total - 1024 ** 3
  )
    throw new HTTPException(409, {
      message:
        'This runtime has insufficient capacity for another replica. No replica or charge was created.',
    })
}
projectReplicas.get(
  '/platform/projects/:ref/read-replicas/capabilities',
  authenticate,
  async (c) => {
    const p = await access(c)
    const [disk] = await sql`select d.size_gb,
      exists(select 1 from openstead.project_pitr where project_ref=d.project_ref and state in ('ready','enabling','disabling')) as pitr
      from openstead.project_disks d where d.project_ref=${p.ref}`
    const enabled =
      blockStorageEnabled &&
      runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER === 'docker' &&
      !!disk &&
      !p.high_availability &&
      !disk.pitr &&
      p.status === 'ACTIVE_HEALTHY'
    return c.json({
      enabled,
      regions: enabled
        ? [{ id: 'local', name: productionNetwork.OPENSTEAD_RUNTIME_REGION_NAME }]
        : [],
      max_replicas: 1,
      monthly_cost: addonRates.replica.cents / 100,
      size: p.compute_size,
      disk_size_gb: disk?.size_gb ?? null,
    })
  }
)
projectReplicas.post('/v1/projects/:ref/read-replicas/setup', authenticate, async (c) => {
  const p = await access(c, true)
  if (p.high_availability)
    throw new HTTPException(409, {
      message: 'Additional read replicas are unavailable for high availability clusters.',
    })
  z.object({ read_replica_region: z.literal('local') })
    .strict()
    .parse(await c.req.json())
  if (!blockStorageEnabled || runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker')
    throw new HTTPException(503, { message: 'Read replica provisioning is not configured.' })
  const replica = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(714014)`
    const [current] =
      await tx`select p.*,m.role,o.mfa_enforced from openstead.projects p join openstead.memberships m on m.organization_id=p.organization_id join openstead.organizations o on o.id=p.organization_id where p.ref=${p.ref} and m.user_id=${c.get('account').id} for update of p,m,o`
    if (
      !current ||
      current.organization_id !== p.organization_id ||
      !['owner', 'administrator'].includes(current.role)
    )
      throw new HTTPException(403, { message: 'Your access changed. Refresh and try again.' })
    if (current.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    const [disk] = await tx`select size_gb from openstead.project_disks where project_ref=${p.ref}`
    if (current.status !== 'ACTIVE_HEALTHY' || !disk)
      throw new HTTPException(409, { message: 'An active project with block storage is required.' })
    const pitr =
      await tx`select 1 from openstead.project_pitr where project_ref=${p.ref} and state in ('ready','enabling','disabling')`
    if (pitr.length)
      throw new HTTPException(409, {
        message: 'Disable point-in-time recovery before adding a read replica.',
      })
    const existing =
      await tx`select * from openstead.project_replicas where project_ref=${p.ref} and status<>'REMOVED'`
    if (existing.length) {
      if (existing[0].operation === 'create') return existing[0]
      throw new HTTPException(409, {
        message:
          'This runtime supports one replica per project. Drop the existing replica before adding another.',
      })
    }
    await assertReplicaCapacity(p.ref, current.compute_size, tx)
    const [r] =
      await tx`insert into openstead.project_replicas(identifier,project_ref,disk_size,actor_id,operation) values(${randomBytes(10).toString('hex')},${p.ref},${disk.size_gb},${c.get('account').id},'create') returning *`
    await acceptAddon(
      tx,
      p.ref,
      c.get('account').id,
      'replica',
      r.identifier,
      c.req.header('X-Openstead-Monthly-Cents')
    )
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.replica_create_requested',${tx.json({ project_ref: p.ref, replica_id: r.identifier })})`
    return r
  })
  return c.json({ identifier: replica.identifier, status: replica.status }, 202)
})
export async function enqueueReplicaOperation(
  c: Context<Env>,
  id: string,
  operation: 'restart' | 'delete'
) {
  const p = await access(c, true)
  const r = await sql.begin(async (tx) => {
    const [current] =
      await tx`select p.*,m.role,o.mfa_enforced from openstead.projects p join openstead.memberships m on m.organization_id=p.organization_id join openstead.organizations o on o.id=p.organization_id where p.ref=${p.ref} and m.user_id=${c.get('account').id} for update of p,m,o`
    if (
      !current ||
      current.organization_id !== p.organization_id ||
      !['owner', 'administrator'].includes(current.role)
    )
      throw new HTTPException(403, { message: 'Your project access changed.' })
    if (current.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    if (!['ACTIVE_HEALTHY', 'INACTIVE'].includes(current.status))
      throw new HTTPException(409, { message: 'Wait for the current project operation to finish.' })
    if (operation === 'restart' && current.status !== 'ACTIVE_HEALTHY')
      throw new HTTPException(409, {
        message: 'Resume the primary project before restarting a replica.',
      })
    const [replica] =
      await tx`select * from openstead.project_replicas where project_ref=${p.ref} and identifier=${id} and status<>'REMOVED' for update`
    if (!replica)
      throw new HTTPException(404, { message: 'Read replica not found in this project.' })
    if (replica.operation === operation) return replica
    if (replica.operation)
      throw new HTTPException(409, { message: 'A replica operation is already running.' })
    const [updated] =
      await tx`update openstead.project_replicas set operation=${operation},status=${operation === 'delete' ? 'GOING_DOWN' : 'RESTARTING'},error=null,actor_id=${c.get('account').id},updated_at=now() where identifier=${id} returning *`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},${'project.replica_' + operation + '_requested'},${tx.json({ project_ref: p.ref, replica_id: id })})`
    return updated
  })
  return r
}
projectReplicas.post('/v1/projects/:ref/read-replicas/remove', authenticate, async (c) => {
  const body = z
    .object({ database_identifier: z.string().regex(/^[a-f0-9]{20}$/) })
    .strict()
    .parse(await c.req.json())
  const r = await enqueueReplicaOperation(c, body.database_identifier, 'delete')
  return c.json({ identifier: r.identifier, status: r.status }, 202)
})
projectReplicas.get(
  '/platform/projects/:ref/databases/:identifier/lag',
  authenticate,
  async (c) => {
    const p = await access(c)
    const r = (await listReplicaRecords(p.ref)).find(
      (r) => r.identifier === c.req.param('identifier')
    )
    if (!r) throw new HTTPException(404, { message: 'Read replica not found in this project.' })
    if (p.status !== 'ACTIVE_HEALTHY' || r.status !== 'ACTIVE_HEALTHY')
      throw new HTTPException(409, {
        message: 'The primary and replica must be healthy to measure replication lag.',
      })
    try {
      return c.json(await measureReplicaLag(r, p))
    } catch {
      throw new HTTPException(503, {
        message: 'Replication lag is unavailable. The replica may be reconnecting.',
      })
    }
  }
)
