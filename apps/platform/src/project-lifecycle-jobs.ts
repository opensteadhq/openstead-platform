import { runtimeProjectScope } from './runtime-project-scope.ts'
import { runtimeSettings } from './project-runtime.ts'
import { drainAuthLogs, stopAuthLogCollector } from './project-auth-log-collector.ts'
import {
  ownedReplicaContainers,
  listReplicaRecords,
  replicaPorts,
} from './project-replica-runtime.ts'
import { resourceLimits } from './project-resource-limits.ts'
import { z } from 'zod'
import { sql } from './database.ts'
import {
  docker,
  removeProjectRuntime,
  runtimePorts,
  type RuntimeProject,
} from './project-runtime.ts'
export type Action = 'pause' | 'resume' | 'restart' | 'delete'
export type Job = {
  id: string
  project_ref: string
  action: Action
  previous_status: string
  actor_id: string | null
  inactivity_triggered?: boolean
}
export const transitions: Record<
  Action,
  { from: string[]; pending: string; done: string; event: string }
> = {
  pause: {
    from: ['ACTIVE_HEALTHY'],
    pending: 'PAUSING',
    done: 'INACTIVE',
    event: 'v1.project.paused',
  },
  resume: {
    from: ['INACTIVE', 'RESTORE_FAILED'],
    pending: 'RESTORING',
    done: 'ACTIVE_HEALTHY',
    event: 'v1.project.restored',
  },
  restart: {
    from: ['ACTIVE_HEALTHY', 'ACTIVE_UNHEALTHY'],
    pending: 'RESTARTING',
    done: 'ACTIVE_HEALTHY',
    event: 'v1.project.restarted',
  },
  delete: {
    from: [
      'ACTIVE_HEALTHY',
      'ACTIVE_UNHEALTHY',
      'INACTIVE',
      'INIT_FAILED',
      'RESTORE_FAILED',
      'PAUSE_FAILED',
    ],
    pending: 'GOING_DOWN',
    done: 'REMOVED',
    event: 'v1.project.removed',
  },
}
let running = false
export async function runProjectLifecycle() {
  if (running) return
  running = true
  const reserved = await sql.reserve()
  let ownsLock = false
  try {
    const [{ locked }] = await reserved`select pg_try_advisory_lock(714015) as locked`
    if (!locked) return
    ownsLock = true
    const [job] = await sql<
      Job[]
    >`select * from openstead.project_lifecycle_jobs where status='pending' and ${runtimeProjectScope('project_ref')} order by created_at limit 1`
    if (!job) return
    const [p] = await sql<
      RuntimeProject[]
    >`select * from openstead.projects where ref=${job.project_ref}`
    try {
      if (job.inactivity_triggered) {
        const [stillEligible] = await sql`
          select 1 from openstead.project_activity a
          join openstead.account_mail m on m.id=a.warning_mail_id
          left join openstead.billing_accounts b on b.organization_id=${p.organization_id}
          where a.project_ref=${p.ref} and a.warning_organization_id=${p.organization_id}
            and coalesce(b.plan,'free')='free'
            and greatest(a.last_active_at,coalesce(b.updated_at,a.last_active_at))<=now()-interval '7 days'
            and m.sent_at<=now()-interval '24 hours'
        `
        if (!stillEligible || process.env.OPENSTEAD_FREE_PROJECT_AUTO_PAUSE !== 'true') {
          await sql.begin(async (tx) => {
            await tx`update openstead.projects set status='ACTIVE_HEALTHY',provisioning_step='ACTIVE_HEALTHY',updated_at=now() where ref=${p.ref} and status='PAUSING'`
            await tx`update openstead.project_lifecycle_jobs set status='failed',finished_at=now() where id=${job.id}`
          })
          return
        }
      }
      const base =
        'openstead-project-' +
        z
          .string()
          .regex(/^[a-f0-9]{20}$/)
          .parse(job.project_ref)
      if (job.action === 'delete') await removeProjectRuntime(job.project_ref)
      else if (job.action === 'pause') {
        await (await import('./project-engine-lifecycle.ts')).stopProjectEngines(p)
        const children = await ownedReplicaContainers(p.ref)
        if (children.length) await docker(['stop', '--time', '5', ...children])
        try {
          await docker(['stop', '--time', '3', base + '-pooler'])
        } catch {}
        if (p.storage_port)
          await docker([
            'stop',
            '--time',
            '5',
            base + '-storage',
            base + '-imgproxy',
            base + '-storage-control',
          ])
        if (p.auth_port) {
          await stopAuthLogCollector(p.ref)
          await docker(['stop', '--time', '5', base + '-auth'])
          await drainAuthLogs(p.ref, base + '-auth', runtimeSettings.OPENSTEAD_DOCKER_CONTEXT)
        }
        await docker(['stop', '--time', '5', base + '-rest', base + '-db'])
        await sql`update openstead.project_replicas set status='INACTIVE' where project_ref=${p.ref} and status in ('ACTIVE_HEALTHY','ACTIVE_UNHEALTHY')`
      } else {
        if (job.action === 'restart')
          await (await import('./project-engine-lifecycle.ts')).stopProjectEngines(p)
        if (job.action === 'restart')
          await docker(['stop', '--time', '5', base + '-rest', base + '-db'])
        const compute = resourceLimits(p.compute_size ?? 'nano', p.high_availability)
        await docker([
          'update',
          '--memory',
          String(compute.memory),
          '--memory-swap',
          String(compute.memory * 2),
          '--cpus',
          String(compute.cpus),
          '--pids-limit',
          String(compute.pids),
          base + '-db',
        ])
        await docker(['start', base + '-db', base + '-rest'])
        const ports = await runtimePorts(p.ref)
        const { ensureProjectAuth } = await import('./project-auth-runtime.ts')
        await ensureProjectAuth({ ...p, db_port: ports.dbPort })
        await (
          await import('./project-storage-runtime.ts')
        ).ensureProjectStorage({ ...p, db_port: ports.dbPort })
        await (
          await import('./project-engine-lifecycle.ts')
        ).restoreProjectEngines({ ...p, db_port: ports.dbPort })
        await sql`update openstead.projects set db_port=${ports.dbPort},rest_port=${ports.restPort} where ref=${p.ref}`
        let healthy = false
        for (let i = 0; i < 40 && !healthy; i++) {
          try {
            healthy = (
              await fetch(`http://127.0.0.1:${ports.restPort}/`, {
                signal: AbortSignal.timeout(1000),
              })
            ).ok
          } catch {}
          if (!healthy) await new Promise((resolve) => setTimeout(resolve, 500))
        }
        if (!healthy) throw Error('ReadinessDeadline')
        if (!p.high_availability)
          await (
            await import('./project-connection-runtime.ts')
          ).reconcileConnections({ ...p, db_port: ports.dbPort })
        const children = await ownedReplicaContainers(p.ref)
        if (children.length) {
          await docker(['start', ...children])
          for (const r of await listReplicaRecords(p.ref)) {
            if (r.status === 'INIT_READ_REPLICA_FAILED') continue
            const ports = await replicaPorts(r.identifier)
            await sql`update openstead.project_replicas set status='RESTARTING',db_port=${ports.dbPort},rest_port=${ports.restPort} where identifier=${r.identifier}`
          }
        }
      }
      await sql.begin(async (tx) => {
        const status = transitions[job.action].done
        await tx`update openstead.projects set status=${status},paused_at=${job.action === 'pause' ? new Date() : null},updated_at=now(),provisioning_step=${status},initialization_error=null where ref=${p.ref}`
        if (job.action === 'resume')
          await tx`insert into openstead.project_activity(project_ref) values(${p.ref}) on conflict(project_ref) do update set last_active_at=now(),warning_mail_id=null`
        if (job.action === 'delete') {
          await tx`delete from openstead.project_branches where project_ref=${p.ref}`
          await tx`update openstead.projects set runtime_secrets=null,db_port=null,rest_port=null where ref=${p.ref}`
          await tx`update openstead.webhook_endpoints set enabled=false where project_ref=${p.ref}`
          await tx`delete from openstead.webhook_deliveries where status<>'success' and endpoint_id in (select id from openstead.webhook_endpoints where project_ref=${p.ref})`
        }
        await tx`update openstead.project_lifecycle_jobs set status='succeeded',finished_at=now() where id=${job.id}`
        await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${job.actor_id},${p.organization_id},${'project.' + job.action + '_completed'},${tx.json({ project_ref: p.ref })})`
        await tx`insert into openstead.webhook_events(id,source_key,organization_id,project_ref,type,payload) values(gen_random_uuid(),${'lifecycle:' + job.id},${p.organization_id},${p.ref},${transitions[job.action].event},${tx.json({ project_ref: p.ref, status })}) on conflict(source_key) do nothing`
      })
    } catch {
      await sql.begin(async (tx) => {
        await tx`update openstead.projects set status=${job.action === 'resume' ? 'RESTORE_FAILED' : job.action === 'pause' ? 'PAUSE_FAILED' : 'ACTIVE_UNHEALTHY'},initialization_error='The project operation failed. Retry from project settings.',updated_at=now() where ref=${job.project_ref}`
        await tx`update openstead.project_lifecycle_jobs set status='failed',finished_at=now() where id=${job.id}`
      })
    }
  } finally {
    if (ownsLock) await reserved`select pg_advisory_unlock(714015)`
    reserved.release()
    running = false
  }
}
