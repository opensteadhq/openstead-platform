import { assertComputeCapacity } from './project-compute.ts'
import { sizeSchema } from './project-compute-catalog.ts'
import { enqueueReplicaOperation } from './project-replicas.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess, projectResponse } from './projects.ts'
import { docker } from './project-runtime.ts'
import { transitions, type Action, type Job } from './project-lifecycle-jobs.ts'

export const projectLifecycle = new Hono<Env>()
projectLifecycle.use('*', authenticate)
const transferBody = z.object({ target_organization_slug: z.string().min(1).max(160) }).strict()
async function authorize(c: Parameters<typeof authenticate>[0], ownerOnly = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, true)
  if (ownerOnly && p.role !== 'owner')
    throw new HTTPException(403, { message: 'Only an organization owner can transfer a project.' })
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, {
      message: 'Complete MFA verification before changing this project.',
    })
  return p
}
async function enqueue(c: Parameters<typeof authenticate>[0], action: Action) {
  const p = await authorize(c)
  if (p.high_availability && ['pause', 'resume', 'restart'].includes(action))
    throw new HTTPException(409, {
      message:
        'Cluster maintenance is unavailable. The high availability cluster manages node recovery automatically.',
    })
  const rule = transitions[action]
  const job = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(714014)`
    const [current] =
      await tx`select p.*,m.role,o.mfa_enforced from openstead.projects p join openstead.memberships m on m.organization_id=p.organization_id join openstead.organizations o on o.id=p.organization_id where p.ref=${p.ref} and m.user_id=${c.get('account').id} for update of p,m,o`
    if (
      !current ||
      current.organization_id !== p.organization_id ||
      !['owner', 'administrator'].includes(current.role)
    )
      throw new HTTPException(403, { message: 'Your current role cannot change this project.' })
    if (current.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    if (
      action === 'delete' &&
      (
        await tx`select 1 from openstead.project_branches b join openstead.projects p on p.ref=b.project_ref where b.parent_project_ref=${p.ref} and p.status<>'REMOVED' limit 1`
      ).length
    )
      throw new HTTPException(409, { message: 'Delete this project’s preview branches first.' })
    const restoring =
      await tx`select 1 from openstead.project_backup_restores where (source_ref=${p.ref} or target_ref=${p.ref}) and status='pending'`
    if (restoring.length)
      throw new HTTPException(409, {
        message: 'Wait for the database restore to finish before changing this project.',
      })
    const [pending] =
      await tx`select * from openstead.project_lifecycle_jobs where project_ref=${p.ref} and status='pending'`
    if (pending) {
      if (pending.action === action) return pending as Job
      throw new HTTPException(409, {
        message: 'Another project operation is running. Wait for it to finish.',
      })
    }
    if (!rule.from.includes(current.status))
      throw new HTTPException(409, {
        message:
          'This operation is unavailable in the current project state. Refresh the project and try again.',
      })
    const [replicaOperation] =
      await tx`select 1 from openstead.project_replicas where project_ref=${p.ref} and operation is not null limit 1`
    if (replicaOperation)
      throw new HTTPException(409, { message: 'Wait for the replica operation to finish.' })
    if (action !== 'delete' && !current.runtime_secrets)
      throw new HTTPException(409, {
        message: 'This project has no configured runtime. Create a new project.',
      })
    if (action === 'resume')
      await assertComputeCapacity(sizeSchema.parse(current.compute_size), p.ref, tx)
    const [job] =
      await tx`insert into openstead.project_lifecycle_jobs(project_ref,action,previous_status,actor_id) values(${p.ref},${action},${current.status},${c.get('account').id}) returning *`
    await tx`update openstead.projects set status=${rule.pending},initialization_error=null,provisioning_step=${rule.pending},updated_at=now() where ref=${p.ref}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},${'project.' + action + '_requested'},${tx.json({ project_ref: p.ref })})`
    return job as Job
  })
  return { p, job }
}
projectLifecycle.post('/:ref/pause', async (c) => {
  await enqueue(c, 'pause')
  return c.json({ ref: c.req.param('ref') }, 202)
})
projectLifecycle.post('/:ref/restore', async (c) => {
  z.object({
    postgres_engine: z.enum(['17', '18']).optional(),
    release_channel: z.literal('ga').optional(),
  })
    .strict()
    .parse(await c.req.json().catch(() => ({})))
  await enqueue(c, 'resume')
  return c.json({ ref: c.req.param('ref') }, 202)
})
projectLifecycle.post('/:ref/restart', async (c) => {
  const body = z
    .object({ database_identifier: z.string().optional() })
    .strict()
    .parse(await c.req.json().catch(() => ({})))
  if (body.database_identifier && body.database_identifier !== c.req.param('ref')) {
    const r = await enqueueReplicaOperation(c, body.database_identifier, 'restart')
    return c.json({ identifier: r.identifier, status: r.status }, 202)
  }
  await enqueue(c, 'restart')
  return c.json({ ref: c.req.param('ref') }, 202)
})
projectLifecycle.post('/:ref/restart-services', async (c) => {
  const body = z
    .object({
      restartRequest: z
        .object({
          region: z.literal('local'),
          services: z.array(z.enum(['postgresql', 'postgrest'])).min(1),
        })
        .strict(),
    })
    .strict()
    .parse(await c.req.json())
  await enqueue(c, 'restart')
  return c.json({ ref: c.req.param('ref') }, 202)
})
projectLifecycle.delete('/:ref', async (c) => {
  const { job } = await enqueue(c, 'delete')
  // The original confirmation dialog promises deletion, not merely acceptance of a job.
  for (let i = 0; i < 120; i++) {
    const [result] =
      await sql`select status from openstead.project_lifecycle_jobs where id=${job.id}`
    if (result?.status === 'succeeded') return c.json({ ref: c.req.param('ref') })
    if (result?.status === 'failed')
      throw new HTTPException(503, {
        message: 'Project cleanup failed. Refresh the project and retry deletion.',
      })
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new HTTPException(503, {
    message: 'Deletion is still running. Refresh the project list to check progress.',
  })
})
projectLifecycle.patch('/:ref', async (c) => {
  const p = await authorize(c)
  const body = z
    .object({ name: z.string().trim().min(3).max(64) })
    .strict()
    .parse(await c.req.json())
  await sql.begin(async (tx) => {
    const [changed] =
      await tx`update openstead.projects p set name=${body.name},updated_at=now() where p.ref=${p.ref} and p.status not in ('REMOVED','GOING_DOWN') and exists(select 1 from openstead.memberships m where m.organization_id=p.organization_id and m.user_id=${c.get('account').id} and m.role in ('owner','administrator')) returning p.ref`
    if (!changed)
      throw new HTTPException(409, {
        message: 'Project access or state changed. Refresh and try again.',
      })
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.updated',${tx.json({ project_ref: p.ref })})`
  })
  return c.json({ ...projectResponse({ ...p, name: body.name }), organization_slug: p.slug })
})
projectLifecycle.get('/:ref/service-versions', async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.status !== 'ACTIVE_HEALTHY')
    throw new HTTPException(409, { message: 'Resume the project to read service versions.' })
  const version = await docker([
    'exec',
    'openstead-project-' +
      z
        .string()
        .regex(/^[a-f0-9]{20}$/)
        .parse(p.ref) +
      '-db',
    'psql',
    '-U',
    'openstead_admin',
    '-d',
    'postgres',
    '-Atc',
    'show server_version',
  ])
  return c.json({ 'supabase-postgres': version, postgrest: '13.0.7' })
})
projectLifecycle.get('/:ref/pause/status', async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  return c.json({
    can_restore: p.status === 'INACTIVE' && !!p.runtime_secrets,
    last_paused_on: p.paused_at?.toISOString() ?? null,
    latest_downloadable_backup_id: null,
    max_days_till_restore_disabled: 0,
    remaining_days_till_restore_disabled: null,
  })
})
async function preview(c: Parameters<typeof authenticate>[0], targetSlug: string) {
  const p = await authorize(c, true)
  const [target] =
    await sql`select o.*,m.role from openstead.organizations o join openstead.memberships m on m.organization_id=o.id where o.slug=${targetSlug} and m.user_id=${c.get('account').id}`
  const errors: { key: string; message: string }[] = []
  if (
    (
      await sql`select 1 from openstead.project_branches b join openstead.projects child on child.ref=b.project_ref where (b.project_ref=${p.ref} or b.parent_project_ref=${p.ref}) and child.status<>'REMOVED' limit 1`
    ).length
  )
    errors.push({
      key: 'branches',
      message:
        'Delete preview branches before transferring the main project. Preview branches cannot be transferred separately.',
    })
  if (!target || target.role !== 'owner')
    errors.push({ key: 'target_access', message: 'You must own the target organization.' })
  if (target?.id === p.organization_id)
    errors.push({ key: 'same_organization', message: 'Select a different organization.' })
  if (!['ACTIVE_HEALTHY', 'INACTIVE'].includes(p.status))
    errors.push({
      key: 'project_busy',
      message: 'Wait for the current project operation to finish.',
    })
  if (target?.mfa_enforced && !c.get('mfaVerified'))
    errors.push({ key: 'mfa', message: 'Complete MFA verification for the target organization.' })
  const [{ count }] = target
    ? await sql`select count(*)::int as count from openstead.projects where organization_id=${target.id} and status not in ('REMOVED','INIT_FAILED')`
    : [{ count: 0 }]
  if (count >= 2)
    errors.push({
      key: 'capacity',
      message: 'The target organization has reached its two-project development limit.',
    })
  return {
    p,
    target,
    result: {
      valid: errors.length === 0,
      errors,
      warnings: [],
      info: [],
      members_exceeding_free_project_limit: [],
      has_permissions_on_source_organization: true,
      has_access_to_target_organization: target?.role === 'owner',
      source_subscription_plan: 'free',
      target_subscription_plan: target ? 'free' : null,
    },
  }
}
projectLifecycle.post('/:ref/transfer/preview', async (c) => {
  const body = transferBody.parse(await c.req.json())
  return c.json((await preview(c, body.target_organization_slug)).result)
})
projectLifecycle.post('/:ref/transfer', async (c) => {
  const body = transferBody.parse(await c.req.json())
  const initial = await preview(c, body.target_organization_slug)
  if (!initial.result.valid || !initial.target)
    throw new HTTPException(409, {
      message: initial.result.errors[0]?.message ?? 'Project cannot be transferred.',
    })
  await sql.begin(async (tx) => {
    // Serialize ownership changes, creation and transfers before checking destination limits.
    await tx`select pg_advisory_xact_lock(714014)`
    await tx`select id from openstead.organizations where id in (${initial.p.organization_id},${initial.target!.id}) order by id for update`
    const [p] = await tx`select * from openstead.projects where ref=${initial.p.ref} for update`
    if (
      p.organization_id !== initial.p.organization_id ||
      !['ACTIVE_HEALTHY', 'INACTIVE'].includes(p.status)
    )
      throw new HTTPException(409, { message: 'Project state changed. Refresh and try again.' })
    const owners =
      await tx`select organization_id from openstead.memberships where user_id=${c.get('account').id} and role='owner' and organization_id in (${p.organization_id},${initial.target!.id}) for update`
    if (owners.length !== 2)
      throw new HTTPException(403, {
        message: 'You must own both organizations to transfer this project.',
      })
    if (
      (
        await tx`select 1 from openstead.project_branches b join openstead.projects child on child.ref=b.project_ref where (b.project_ref=${p.ref} or b.parent_project_ref=${p.ref}) and child.status<>'REMOVED' limit 1`
      ).length
    )
      throw new HTTPException(409, {
        message:
          'Delete preview branches before transferring the main project. Preview branches cannot be transferred separately.',
      })
    const [{ count }] =
      await tx`select count(*)::int as count from openstead.projects where organization_id=${initial.target!.id} and status not in ('REMOVED','INIT_FAILED')`
    if (count >= 2)
      throw new HTTPException(409, {
        message: 'The target organization has reached its project limit.',
      })
    const orgs =
      await tx`select mfa_enforced from openstead.organizations where id in (${p.organization_id},${initial.target!.id})`
    if (orgs.some((o) => o.mfa_enforced) && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    // Source endpoints must not retain access to events after ownership moves.
    await tx`update openstead.webhook_endpoints set enabled=false where project_ref=${p.ref}`
    await tx`delete from openstead.webhook_deliveries where status<>'success' and endpoint_id in (select id from openstead.webhook_endpoints where project_ref=${p.ref})`
    await tx`update openstead.projects set organization_id=${initial.target!.id},updated_at=now() where ref=${p.ref}`
    for (const orgId of [p.organization_id, initial.target!.id]) {
      await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${orgId},'project.transferred',${tx.json({ project_ref: p.ref })})`
      await tx`insert into openstead.webhook_events(id,source_key,organization_id,project_ref,type,payload) values(gen_random_uuid(),${'transfer:' + p.ref + ':' + orgId + ':' + crypto.randomUUID()},${orgId},${p.ref},'v1.project.transferred',${tx.json({ project_ref: p.ref })})`
    }
  })
  return c.json({ ref: initial.p.ref, organization_slug: initial.target.slug })
})
