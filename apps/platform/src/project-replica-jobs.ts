import { runtimeProjectScope } from './runtime-project-scope.ts'
import { sql } from './database.ts'
import { docker, type RuntimeProject } from './project-runtime.ts'
import { blockStorageEnabled, diskNames } from './project-block-storage.ts'
import {
  dropReplicaSlot,
  listReplicaRecords,
  measureReplicaLag,
  removeReplicaRuntime,
  replicaPorts,
  startReplica,
  type Replica,
} from './project-replica-runtime.ts'
let running = false
let lastHealthCheck = 0
export async function runReplicaJobs() {
  if (running || !blockStorageEnabled) return
  running = true
  let reserved: Awaited<ReturnType<typeof sql.reserve>> | undefined,
    locked = false
  try {
    reserved = await sql.reserve()
    const [lock] = await reserved`select pg_try_advisory_lock(714015) as locked`
    locked = lock.locked
    if (!locked) return
    const [r] = await sql<
      Replica[]
    >`select * from openstead.project_replicas where operation is not null and ${runtimeProjectScope('project_ref')} order by created_at limit 1`
    if (r) {
      const [p] = await sql<
        RuntimeProject[]
      >`select * from openstead.projects where ref=${r.project_ref}`
      try {
        if (r.operation === 'delete') await removeReplicaRuntime(r, p)
        else {
          if (p.status !== 'ACTIVE_HEALTHY') return
          if (r.operation === 'restart')
            await docker([
              'stop',
              '--time',
              '5',
              diskNames(r.identifier).db.replace(/-db$/, '-rest'),
              diskNames(r.identifier).db,
            ])
          const ports = await startReplica(r, p)
          const lag = await measureReplicaLag(r, p)
          await sql`insert into openstead.replica_lag_samples(identifier,lag_seconds,lag_bytes) values(${r.identifier},${lag.seconds},${lag.bytes})`
          await sql`update openstead.project_replicas set db_port=${ports.dbPort},rest_port=${ports.restPort} where identifier=${r.identifier}`
        }
        const status = r.operation === 'delete' ? 'REMOVED' : 'ACTIVE_HEALTHY'
        await sql.begin(async (tx) => {
          await tx`update openstead.project_replicas set status=${status},operation=null,error=null,updated_at=now() where identifier=${r.identifier}`
          await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${r.actor_id},${p.organization_id},${'project.replica_' + r.operation + '_completed'},${tx.json({ project_ref: p.ref, replica_id: r.identifier })})`
        })
      } catch (error) {
        console.error(
          'Read replica operation failed:',
          error instanceof Error ? error.message : 'Unknown error'
        )
        if (r.operation === 'create') {
          const [fresh] = await sql<
            Replica[]
          >`select * from openstead.project_replicas where identifier=${r.identifier}`
          try {
            await removeReplicaRuntime(fresh, p)
          } catch {}
        }
        const message =
          'The read replica operation failed. The primary database is unchanged. Retry restarting the replica, or drop it and create a replacement.'
        await sql.begin(async (tx) => {
          await tx`update openstead.project_replicas set status=${r.operation === 'create' ? 'INIT_READ_REPLICA_FAILED' : 'ACTIVE_UNHEALTHY'},operation=null,error=${message},updated_at=now() where identifier=${r.identifier}`
          await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${r.actor_id},${p.organization_id},'project.replica_operation_failed',${tx.json({ project_ref: p.ref, replica_id: r.identifier, operation: r.operation })})`
        })
      }
      return
    }
    if (Date.now() - lastHealthCheck < 5000) return
    lastHealthCheck = Date.now()
    const projects = await sql<
      RuntimeProject[]
    >`select * from openstead.projects where status='ACTIVE_HEALTHY' and ${runtimeProjectScope('ref')} and exists(select 1 from openstead.project_replicas where project_ref=projects.ref)`
    for (const p of projects) {
      for (const replica of await listReplicaRecords(p.ref)) {
        if (!['ACTIVE_HEALTHY', 'ACTIVE_UNHEALTHY', 'RESTARTING'].includes(replica.status)) continue
        try {
          const lag = await measureReplicaLag(replica, p),
            ports = await replicaPorts(replica.identifier)
          const response = await fetch('http://127.0.0.1:' + ports.restPort + '/', {
            signal: AbortSignal.timeout(1000),
          })
          if (!response.ok) throw Error('Replica API unavailable')
          await sql`update openstead.project_replicas set status='ACTIVE_HEALTHY',error=null,db_port=${ports.dbPort},rest_port=${ports.restPort},updated_at=now() where identifier=${replica.identifier} and operation is null and status in ('ACTIVE_HEALTHY','ACTIVE_UNHEALTHY','RESTARTING')`
          await sql`insert into openstead.replica_lag_samples(identifier,lag_seconds,lag_bytes) values(${replica.identifier},${lag.seconds},${lag.bytes})`
        } catch {
          await sql`update openstead.project_replicas set status='ACTIVE_UNHEALTHY',error='The replica is not streaming or its endpoint is unavailable. Restart it, or drop and recreate it if required WAL is no longer retained.',updated_at=now() where identifier=${replica.identifier} and operation is null and status in ('ACTIVE_HEALTHY','ACTIVE_UNHEALTHY','RESTARTING')`
        }
      }
      const removed = await sql<
        Replica[]
      >`select * from openstead.project_replicas where project_ref=${p.ref} and status='REMOVED'`
      for (const replica of removed) await dropReplicaSlot(p, replica.identifier)
    }
    await sql`delete from openstead.replica_lag_samples where sampled_at<now()-interval '7 days'`
  } finally {
    try {
      if (locked && reserved) await reserved`select pg_advisory_unlock(714015)`
    } finally {
      reserved?.release()
      running = false
    }
  }
}
