import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { acceptAddon } from './project-addon-billing.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { projectAdmin } from './project-connection-runtime.ts'
import { runtimeSettings } from './project-runtime.ts'

export const projectPitr = new Hono<Env>()
export async function pitrInfo(ref: string) {
  const [c] = await sql`select * from openstead.project_pitr where project_ref=${ref}`
  if (!c)
    return {
      state: 'disabled',
      retention_days: 7,
      error: null,
      enabled: false,
      earliest: undefined as number | undefined,
      latest: undefined as number | undefined,
    }
  const [window] =
    await sql`select min(greatest(started_at,now()-${c.retention_days}*interval '1 day')) as first,max(archived_at) as last from openstead.project_pitr_epochs where project_ref=${ref} and base_complete and archived_at>now()-${c.retention_days}*interval '1 day'`
  return {
    state: c.state as string,
    retention_days: c.retention_days as number,
    error: c.error as string | null,
    enabled: ['ready', 'enabling'].includes(c.state),
    earliest: window.first ? Math.ceil(window.first.getTime() / 1000) : undefined,
    latest: window.last ? Math.floor(window.last.getTime() / 1000) : undefined,
  }
}
async function access(c: Parameters<typeof authenticate>[0], write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  return p
}
export async function pitrPreflight(
  p: Awaited<ReturnType<typeof projectAccess>>,
  allowFailed = false
) {
  if (runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker')
    throw new HTTPException(503, {
      message: 'Continuous backups are not configured. Contact the Openstead operator.',
    })
  if (
    !['ACTIVE_HEALTHY', ...(allowFailed ? ['RESTORE_FAILED'] : [])].includes(p.status) ||
    p.high_availability
  )
    throw new HTTPException(409, {
      message: 'Use an active standard database project for point-in-time recovery.',
    })
  const replicas =
    await sql`select 1 from openstead.project_replicas where project_ref=${p.ref} and status<>'REMOVED'`
  if (replicas.length)
    throw new HTTPException(409, {
      message: 'Remove read replicas before changing point-in-time recovery.',
    })
  const db = projectAdmin(p)
  try {
    const invalid =
      await db`select 1 from pg_tablespace where spcname not in ('pg_default','pg_global') union all select 1 from pg_replication_slots union all select 1 from pg_prepared_xacts union all select 1 from pg_subscription`
    if (invalid.length)
      throw new HTTPException(409, {
        message:
          'Remove external tablespaces, replication slots and subscriptions, and resolve prepared transactions before enabling recovery.',
      })
    const [size] =
      await db`select sum(pg_database_size(oid))::float8 as bytes from pg_database where not datistemplate`
    if (size.bytes > 256 * 1024 ** 2)
      throw new HTTPException(409, {
        message:
          'This database exceeds the 256 MiB PITR size limit. Export a backup before continuing.',
      })
  } finally {
    await db.end()
  }
}
projectPitr.get('/platform/database/:ref/backups/pitr/status', authenticate, async (c) =>
  c.json(await pitrInfo((await access(c)).ref))
)
projectPitr.post('/platform/database/:ref/backups/pitr/config', authenticate, async (c) => {
  const p = await access(c, true),
    body = z
      .object({
        enabled: z.boolean(),
        retention_days: z.union([z.literal(7), z.literal(14), z.literal(28)]).default(7),
      })
      .strict()
      .parse(await c.req.json())
  await pitrPreflight(p)
  await sql.begin(async (tx) => {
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
    const pending =
      await tx`select 1 from openstead.project_backup_restores where target_ref=${p.ref} and status='pending'`
    if (pending.length) throw new HTTPException(409, { message: 'Wait for the restore to finish.' })
    const [config] = await tx`select * from openstead.project_pitr where project_ref=${p.ref}`
    // Backup epochs rotate independently of the retention subscription.
    const clearRetention = () =>
      tx`delete from openstead.project_addon_terms where project_ref=${p.ref} and addon in ('pitr_7','pitr_14','pitr_28')`
    const acceptRetention = async (epoch: string) => {
      await clearRetention()
      await acceptAddon(
        tx,
        p.ref,
        c.get('account').id,
        `pitr_${body.retention_days}`,
        epoch,
        c.req.header('X-Openstead-Monthly-Cents')
      )
    }
    if (config?.state === 'ready' && body.enabled) {
      if (config.retention_days === body.retention_days) return
      await acceptRetention(config.epoch)
      await tx`update openstead.project_pitr set retention_days=${body.retention_days},updated_at=now() where project_ref=${p.ref}`
      return
    }
    if (!body.enabled && (!config || config.state === 'disabled')) return
    let epoch = config?.epoch
    if (body.enabled) {
      const [e] =
        await tx`insert into openstead.project_pitr_epochs(project_ref) values(${p.ref}) returning id`
      epoch = e.id
      await acceptRetention(e.id)
    } else await clearRetention()
    await tx`insert into openstead.project_pitr(project_ref,state,retention_days,epoch) values(${p.ref},${body.enabled ? 'enabling' : 'disabling'},${body.retention_days},${epoch ?? null}) on conflict(project_ref) do update set state=excluded.state,retention_days=excluded.retention_days,epoch=excluded.epoch,error=null,updated_at=now()`
    await tx`update openstead.projects set status='RESTARTING',provisioning_step=${body.enabled ? 'Preparing point-in-time recovery' : 'Disabling point-in-time recovery'},updated_at=now() where ref=${p.ref}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.pitr_configured',${tx.json({ project_ref: p.ref, enabled: body.enabled, retention_days: body.retention_days })})`
  })
  return c.json({ accepted: true }, 202)
})
projectPitr.post('/platform/database/:ref/backups/pitr', authenticate, async (c) => {
  const p = await access(c, true),
    body = z
      .object({ recovery_time_target_unix: z.number().int().positive().max(253402300799) })
      .strict()
      .parse(await c.req.json())
  await pitrPreflight(p, true)
  const target = new Date(body.recovery_time_target_unix * 1000)
  const id = await sql.begin(async (tx) => {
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
      throw new HTTPException(409, { message: 'Wait for the current operation to finish.' })
    const [epoch] =
      await tx`select e.id from openstead.project_pitr_epochs e join openstead.project_pitr c on c.project_ref=e.project_ref where e.project_ref=${p.ref} and e.base_complete and e.started_at<=${target} and e.archived_at>=${target} and ${target}>=now()-c.retention_days*interval '1 day' and c.state in ('ready','failed') order by e.started_at desc limit 1`
    if (!epoch)
      throw new HTTPException(409, {
        message: 'Choose a time inside the available recovery window and refresh the page.',
      })
    const [job] =
      await tx`insert into openstead.project_backup_restores(source_ref,target_ref,pitr_epoch,recovery_target,actor_id) values(${p.ref},${p.ref},${epoch.id},${target},${c.get('account').id}) returning id`
    await tx`update openstead.projects set status='RESTORING',provisioning_step='Restoring archived database changes',updated_at=now() where ref=${p.ref}`
    return job.id
  })
  return c.json({ tracking_id: id }, 202)
})
