import { reconcileProjectAuth } from './project-auth-runtime.ts'
import { runProjectPitr } from './project-pitr-worker.ts'
import { runProjectBackups } from './project-backup-worker.ts'
import { runProjectUpgrades } from './project-upgrade-worker.ts'
import { runReplicaJobs } from './project-replica-jobs.ts'
import { runDiskResizing } from './project-disk.ts'
import { runComputeResizing } from './project-compute.ts'
import { collectProjectMetrics } from './project-metrics.ts'
import { reconcileApiConfigs } from './project-api-config.ts'
import { runProjectLifecycle } from './project-lifecycle-jobs.ts'
import { runProjectProvisioning } from './project-runtime.ts'
import { runPlatformWebhooks } from './webhook-events.ts'
import { runAuditDrainDelivery } from './audit-drains.ts'
import { purgeExpiredAuditEvents } from './audit.ts'
import { runAccountMaintenance } from './account-deletion.ts'
import { serve } from '@hono/node-server'
import { app } from './app.ts'
import { config } from './config.ts'
import { migrate, sql } from './database.ts'

await migrate()
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: config.PORT }, () =>
  console.log(`Openstead account API is listening on http://localhost:${config.PORT}`)
)
let maintenanceRunning = false
const maintenance = async () => {
  if (maintenanceRunning) return
  maintenanceRunning = true
  try {
    await runAccountMaintenance()
    await purgeExpiredAuditEvents()
    await sql`delete from openstead.project_api_metrics where bucket<now()-interval '7 days'`
  } catch {
    console.error('Account maintenance failed; queued work will be retried.')
  } finally {
    maintenanceRunning = false
  }
}
void maintenance()
const maintenanceTimer = setInterval(() => void maintenance(), 60_000)
maintenanceTimer.unref()
const configTimer = setInterval(
  () =>
    void reconcileApiConfigs()
      .then(() => reconcileProjectAuth())
      .catch(() => console.error('API configuration reconciliation failed.')),
  15000
)
configTimer.unref()
let metricsRunning = false
const metricsTimer = setInterval(async () => {
  if (metricsRunning) return
  metricsRunning = true
  try {
    await collectProjectMetrics()
  } catch {
    console.error('Project metrics collection failed.')
  } finally {
    metricsRunning = false
  }
}, 30000)
metricsTimer.unref()
let drainsRunning = false
const projectTimer = setInterval(
  () =>
    void runProjectLifecycle()
      .then(() => runComputeResizing())
      .then(() => runDiskResizing())
      .then(() => runReplicaJobs())
      .then(() => runProjectProvisioning())
      .then(() => runProjectUpgrades())
      .then(() => runProjectBackups())
      .then(() => runProjectPitr())
      .catch(() =>
        console.error('Project provisioning worker failed; queued work will be retried.')
      ),
  2000
)
projectTimer.unref()
const drainTimer = setInterval(async () => {
  if (drainsRunning) return
  drainsRunning = true
  try {
    await runAuditDrainDelivery()
    await runPlatformWebhooks()
  } catch {
    console.error('Audit delivery worker failed; pending events will be retried.')
  } finally {
    drainsRunning = false
  }
}, 5000)
drainTimer.unref()
async function shutdown() {
  clearInterval(drainTimer)
  clearInterval(projectTimer)
  clearInterval(configTimer)
  clearInterval(metricsTimer)
  clearInterval(maintenanceTimer)
  server.close()
  await sql.end()
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
