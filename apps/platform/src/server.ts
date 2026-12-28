import { reconcilePublicPostgres } from './public-postgres.ts'
import { runtimeProjectScope } from './runtime-project-scope.ts'
import './instatus.ts'
import { close } from '@instatus/otel/node'
import { reconcileRuntimeEndpoints } from './runtime-endpoints.ts'
import { runtimePreflight } from './runtime-preflight.ts'
import { reconcileProjectResourceLimits } from './project-resource-limits.ts'
import { runMailDelivery } from './mail-worker.ts'
import { meterProjectAddons } from './project-addon-billing.ts'
import { meterSizeOverages } from './quota-size-billing.ts'
import { invoiceClosedOverages } from './quota-overage-invoices.ts'
import { runQuotaWorker } from './quota-worker.ts'
import { runPipelineMetering } from './project-pipeline-metering.ts'
import { recoverSigningKeyRollouts } from './project-signing-keys.ts'
import { runProjectLogDrains } from './project-log-drains.ts'
import { runGitHubBranches } from './github-branch-worker.ts'
import { reconcileServiceLogs, stopServiceLogs } from './project-service-logs.ts'
import { runStandaloneCompute } from './standalone-compute-runtime.ts'
import { reconcileEdgeLogCollectors, stopEdgeLogCollectors } from './project-edge-log-collector.ts'
import { attachRealtimeUpgrades } from './project-realtime-gateway.ts'
import type { Server } from 'node:http'
import { pruneAuthLogStores } from './project-auth-log-store.ts'
import { reconcileAuthLogCollectors, stopAuthLogCollectors } from './project-auth-log-collector.ts'
import { runtimeSettings } from './project-runtime.ts'
import { reconcileProjectAuth } from './project-auth-runtime.ts'
import { runProjectPitr } from './project-pitr-worker.ts'
import { runProjectBackups } from './project-backup-worker.ts'
import { runProjectUpgrades } from './project-upgrade-worker.ts'
import { runReplicaJobs } from './project-replica-jobs.ts'
import { runDiskResizing } from './project-disk.ts'
import { runComputeResizing } from './project-compute.ts'
import { collectProjectMetrics } from './project-metrics.ts'
import { reconcileApiConfigs } from './project-api-config.ts'
import { runProjectInactivity } from './project-inactivity.ts'
import { runProjectLifecycle } from './project-lifecycle-jobs.ts'
import { runProjectProvisioning } from './project-runtime.ts'
import { runPlatformWebhooks } from './webhook-events.ts'
import { runAuditDrainDelivery } from './audit-drains.ts'
import { purgeExpiredAuditEvents } from './audit.ts'
import { runAccountMaintenance } from './account-deletion.ts'
import { serve } from '@hono/node-server'
import { app } from './app.ts'
import { routeProjectHost } from './project-host-routing.ts'
import { config } from './config.ts'
import { productionNetwork } from './production-network.ts'
import { attachRemoteRuntimeUpgrades } from './runtime-websocket.ts'
import { migrate, sql } from './database.ts'

await runtimePreflight()
await migrate()
await reconcileRuntimeEndpoints()
const ownsRuntimes =
  productionNetwork.OPENSTEAD_SERVICE_ROLE !== 'control' &&
  runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'disabled'
const ownsAccounts = productionNetwork.OPENSTEAD_SERVICE_ROLE !== 'runtime'
if (ownsRuntimes) void recoverSigningKeyRollouts()
const server = serve({ fetch: routeProjectHost(app.fetch), hostname: config.HOST, port: config.PORT }, () =>
  console.log(`Openstead account API is listening on port ${config.PORT}`)
)
if (productionNetwork.OPENSTEAD_SERVICE_ROLE === 'control')
  attachRemoteRuntimeUpgrades(server as Server)
else attachRealtimeUpgrades(server as Server)
let endpointsRunning = false
const endpointsTimer = setInterval(async () => {
  if (!ownsRuntimes || endpointsRunning) return
  endpointsRunning = true
  try {
    await reconcileRuntimeEndpoints()
    await reconcilePublicPostgres()
  } catch {
    console.error('Runtime endpoint reconciliation failed; it will be retried.')
  } finally {
    endpointsRunning = false
  }
}, 10000)
endpointsTimer.unref()
let quotaRunning = false
const quotaPass = async () => {
  if (!ownsRuntimes) return
  if (quotaRunning) return
  quotaRunning = true
  try {
    await reconcileProjectResourceLimits()
    await runQuotaWorker()

  } catch {
    console.error('Quota worker failed; retrying.')
  } finally {
    quotaRunning = false
  }
}
void quotaPass()
const quotaTimer = setInterval(() => void quotaPass(), 60000)
quotaTimer.unref()
let overageRunning = false
const overagePass = async () => {
  if (!ownsAccounts || overageRunning) return
  overageRunning = true
  try {
    await meterSizeOverages()
    await meterProjectAddons().catch(() =>
      console.error('Add-on metering failed. Retrying next minute.')
    )
    await invoiceClosedOverages()
  } catch {
    console.error('Usage billing worker failed; retrying.')
  } finally {
    overageRunning = false
  }
}
void overagePass()
const overageTimer = setInterval(() => void overagePass(), 60000)
overageTimer.unref()
let inactivityRunning = false
const inactivityTimer = setInterval(async () => {
  if (!ownsRuntimes || inactivityRunning) return
  inactivityRunning = true
  try {
    await runProjectInactivity()
  } catch {
    console.error('Free project inactivity check failed; retrying.')
  } finally {
    inactivityRunning = false
  }
}, 60_000)
inactivityTimer.unref()
let mailRunning = false
const mailPass = async () => {
  if (!ownsAccounts) return
  if (mailRunning) return
  mailRunning = true
  try {
    await runMailDelivery()
  } catch {
    console.error('Mail delivery worker failed; retrying.')
  } finally {
    mailRunning = false
  }
}
void mailPass()
const mailTimer = setInterval(() => void mailPass(), 5000)
mailTimer.unref()
let logsRunning = false
const collectLogs = async () => {
  if (!ownsRuntimes) return
  if (logsRunning) return
  logsRunning = true
  try {
    const projects = await sql<
      { ref: string; status: string; auth_port: number | null }[]
    >`select ref,status,auth_port from openstead.projects where status<>'REMOVED' and ${runtimeProjectScope('ref')}`
    await reconcileAuthLogCollectors(projects, runtimeSettings.OPENSTEAD_DOCKER_CONTEXT)
    await reconcileEdgeLogCollectors(runtimeSettings.OPENSTEAD_DOCKER_CONTEXT)
    await reconcileServiceLogs()
    await runStandaloneCompute()
  } catch {
    console.error('Runtime log collection reconciliation failed; retrying.')
  } finally {
    logsRunning = false
  }
}
void collectLogs()
const authLogsTimer = setInterval(() => void collectLogs(), 2000)
authLogsTimer.unref()
let maintenanceRunning = false
const maintenance = async () => {
  if (!ownsAccounts) return
  if (maintenanceRunning) return
  maintenanceRunning = true
  try {
    await runAccountMaintenance()
    await purgeExpiredAuditEvents()
    pruneAuthLogStores()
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
    ownsRuntimes &&
    void reconcileApiConfigs()
      .then(() => reconcileProjectAuth())
      .then(() => recoverSigningKeyRollouts())
      .catch(() => console.error('API configuration reconciliation failed.')),
  15000
)
configTimer.unref()
let metricsRunning = false
const metricsTimer = setInterval(async () => {
  if (!ownsRuntimes) return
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
    ownsRuntimes &&
    void runProjectLifecycle()
      .then(() => runComputeResizing())
      .then(() => runDiskResizing())
      .then(() => runReplicaJobs())
      .then(() => runProjectProvisioning())
      .then(() => runGitHubBranches())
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
    if (ownsAccounts) await runAuditDrainDelivery()
    if (ownsRuntimes) await runProjectLogDrains()
    if (ownsAccounts) await runPlatformWebhooks()
  } catch {
    console.error('Audit delivery worker failed; pending events will be retried.')
  } finally {
    drainsRunning = false
  }
}, 5000)
drainTimer.unref()
const pipelineMeterTimer = setInterval(
  () =>
    ownsRuntimes &&
    void runPipelineMetering().catch(() =>
      console.error('Pipeline accounting is pending; collection will retry.')
    ),
  5000
)
pipelineMeterTimer.unref()
let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  // Stream collectors must not leave a deployment or watch restart waiting indefinitely.
  const deadline = setTimeout(() => process.exit(1), 15000)
  deadline.unref()
  clearInterval(endpointsTimer)
  clearInterval(quotaTimer)
  clearInterval(overageTimer)
  clearInterval(mailTimer)
  clearInterval(pipelineMeterTimer)
  clearInterval(authLogsTimer)
  clearInterval(drainTimer)
  clearInterval(projectTimer)
  clearInterval(configTimer)
  clearInterval(metricsTimer)
  clearInterval(maintenanceTimer)
  server.close()
  await stopServiceLogs()
  await stopEdgeLogCollectors()
  await stopAuthLogCollectors()
  await sql.end({ timeout: 5 })
  await close(2000)
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
