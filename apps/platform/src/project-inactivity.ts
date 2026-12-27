import { runtimeProjectScope } from './runtime-project-scope.ts'
import { config } from './config.ts'
import { sql } from './database.ts'
import { enqueueMail } from './mail-worker.ts'
import { projectAdmin } from './project-connection-runtime.ts'
import type { RuntimeProject } from './project-runtime.ts'

const day = 86_400_000

export function inactivityAction(
  now: number,
  lastActivity: number,
  warningSent: number | null,
  hasWarning: boolean
) {
  if (now - lastActivity < 6 * day) return 'wait'
  if (!hasWarning) return 'warn'
  if (now - lastActivity >= 7 * day && warningSent !== null && now - warningSent >= day)
    return 'pause'
  return 'wait'
}

export function inactivityEnabled() {
  return process.env.OPENSTEAD_FREE_PROJECT_AUTO_PAUSE === 'true'
}

export async function recordProjectActivity(ref: string) {
  if (!inactivityEnabled()) return
  await sql`
    insert into openstead.project_activity(project_ref)
      select ref from openstead.projects where ref=${ref} and status='ACTIVE_HEALTHY'
    on conflict(project_ref) do update set last_active_at=now(),warning_mail_id=null
    where openstead.project_activity.last_active_at<now()-interval '1 minute'
       or openstead.project_activity.warning_mail_id is not null
  `
}

export async function runProjectInactivity() {
  if (!inactivityEnabled()) return
  // Start the first observation window when the policy is enabled, including existing projects.
  await sql`
    insert into openstead.project_activity(project_ref)
      select p.ref from openstead.projects p
      left join openstead.billing_accounts b on b.organization_id=p.organization_id
      where ${runtimeProjectScope('p.ref')} and p.status='ACTIVE_HEALTHY' and coalesce(b.plan,'free')='free'
    on conflict(project_ref) do nothing
  `
  const projects = await sql<RuntimeProject[]>`
    select p.* from openstead.projects p
    left join openstead.billing_accounts b on b.organization_id=p.organization_id
    where ${runtimeProjectScope('p.ref')} and p.status='ACTIVE_HEALTHY' and not p.high_availability
      and coalesce(b.plan,'free')='free' and p.runtime_secrets is not null and p.db_port is not null
  `
  for (const project of projects) {
    if (await observeDatabaseActivity(project)) await reviewProject(project.ref)
  }
}

async function observeDatabaseActivity(project: RuntimeProject) {
  const db = projectAdmin(project)
  try {
    const [{ calls, active }] = await db<{ calls: string; active: boolean }[]>`
      with customer_roles as (
        select r.oid from pg_roles r where r.rolname='postgres' or (
        r.oid>=16384 and r.rolcanlogin
        and r.rolname !~ '^(pg_|openstead_|supabase_)'
        and r.rolname not in ('authenticator','anon','authenticated','service_role')
        )
      )
      select coalesce((select sum(s.calls) from extensions.pg_stat_statements(false) s
        join customer_roles r on r.oid=s.userid),0)::bigint::text as calls,
        exists(select 1 from pg_stat_activity a join customer_roles r on r.oid=a.usesysid
          where a.backend_type='client backend' and a.state in ('active','idle in transaction','idle in transaction (aborted)')) as active
    `
    if (active) {
      await recordProjectActivity(project.ref)
      return false
    }
    const [changed] = await sql`
      update openstead.project_activity set database_calls=${calls}::bigint,last_active_at=now(),warning_mail_id=null
      where project_ref=${project.ref} and database_calls is distinct from ${calls}::bigint returning project_ref
    `
    return !changed
  } catch {
    // A missing or reset observation window can never justify stopping a project.
    await recordProjectActivity(project.ref)
    return false
  } finally {
    await db.end({ timeout: 1 })
  }
}

async function reviewProject(ref: string) {
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(714014)`
    const [p] = await tx`
      select p.ref,p.name,p.organization_id,a.last_active_at,a.warning_mail_id,
        a.warning_organization_id,m.sent_at
      from openstead.projects p
      join openstead.organizations o on o.id=p.organization_id
      join openstead.project_activity a on a.project_ref=p.ref
      left join openstead.account_mail m on m.id=a.warning_mail_id
      where p.ref=${ref} and ${runtimeProjectScope('p.ref')} and p.status='ACTIVE_HEALTHY' and not p.high_availability
        and p.runtime_secrets is not null
        and not exists(select 1 from openstead.project_lifecycle_jobs j where j.project_ref=p.ref and j.status='pending')
        and not exists(select 1 from openstead.project_backup_restores r where (r.source_ref=p.ref or r.target_ref=p.ref) and r.status='pending')
        and not exists(select 1 from openstead.project_replicas r where r.project_ref=p.ref and r.operation is not null)
      for update of p,o,a
    `
    if (!p) return
    const [billing] = await tx`select plan,updated_at from openstead.billing_accounts where organization_id=${p.organization_id} for update`
    if (billing && billing.plan !== 'free') return
    if (p.warning_mail_id && p.warning_organization_id !== p.organization_id) {
      await tx`update openstead.project_activity set last_active_at=now(),warning_mail_id=null where project_ref=${ref}`
      return
    }
    const lastActivity = Math.max(p.last_active_at.getTime(), billing?.updated_at?.getTime() ?? 0)
    if (p.sent_at && p.sent_at.getTime() < lastActivity) {
      await tx`update openstead.project_activity set warning_mail_id=null where project_ref=${ref}`
      return
    }
    const action = inactivityAction(Date.now(), lastActivity, p.sent_at?.getTime() ?? null, !!p.warning_mail_id)
    if (action === 'wait') return
    if (action === 'warn') {
      const [owner] = await tx<{ email: string }[]>`
        select u.email from openstead.memberships m join auth.users u on u.id=m.user_id
        where m.organization_id=${p.organization_id} and m.role='owner' and u.email_confirmed_at is not null
        order by u.id limit 1
      `
      if (!owner) return
      const key = `project-idle:${ref}:${lastActivity}`
      await enqueueMail(
        owner.email,
        'Your Openstead Free project is nearing an inactivity pause',
        `Your Free project "${p.name}" has been inactive for at least six days. Openstead will pause it after seven days of inactivity and at least 24 hours after this email. To keep it active, make a request from your app or run a query in the SQL Editor. If it pauses, you can resume it from the dashboard with its data and settings intact.\n\n${config.SITE_URL}/project/${ref}`,
        key,
        tx
      )
      await tx`update openstead.project_activity set warning_mail_id=(select id from openstead.account_mail where dedup_key=${key}),warning_organization_id=${p.organization_id} where project_ref=${ref}`
      return
    }

    await tx`insert into openstead.project_lifecycle_jobs(project_ref,action,previous_status,inactivity_triggered) values(${ref},'pause','ACTIVE_HEALTHY',true)`
    await tx`update openstead.projects set status='PAUSING',provisioning_step='PAUSING',initialization_error=null,updated_at=now() where ref=${ref}`
    await tx`insert into openstead.audit_events(organization_id,action,details) values(${p.organization_id},'project.pause_requested',${tx.json({ project_ref: ref, reason: 'inactivity' })})`
  })
}
