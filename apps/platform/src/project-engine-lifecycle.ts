import { sql } from './database.ts'
import { docker, type RuntimeProject } from './project-runtime.ts'
import { ensureProjectRealtime } from './project-realtime-runtime.ts'
import {
  startEdgeDeployment,
  waitForEdgeDeployment,
  type EdgeSource,
} from './project-edge-runtime.ts'
export async function stopProjectEngines(p: RuntimeProject) {
  if (!/^[a-f0-9]{20}$/.test(p.ref)) throw Error('Invalid project.')
  const base = `openstead-project-${p.ref}`
  const containers = (
    await docker(['ps', '--filter', `label=openstead.project=${p.ref}`, '--format', '{{.Names}}'])
  ).split('\n')
  const engines = containers.filter(
    (name) =>
      name === base + '-realtime' ||
      name.startsWith('openstead-etl-') ||
      name.startsWith(base + '-edge-') ||
      name.startsWith('openstead-compute-' + p.ref + '-') ||
      name.startsWith(base + '-analytics-')
  )
  if (engines.length) await docker(['stop', '--time', '5', ...engines])
}
export async function restoreProjectEngines(p: RuntimeProject, initialize = false) {
  const pipelines =
    await sql`select id,config,destination_encrypted from openstead.pipelines where project_ref=${p.ref} and desired_running`
  if (pipelines.length) {
    const { startPipelineRuntime } = await import('./project-pipeline-runtime.ts')
    const { pipelineConfig, openDestination } = await import('./project-pipeline-config.ts')
    for (const pipeline of pipelines)
      await startPipelineRuntime(
        p,
        pipeline.id,
        pipelineConfig.parse(pipeline.config),
        openDestination(pipeline.destination_encrypted)
      )
  }
  await (await import('./standalone-compute-runtime.ts')).restoreProjectCompute(p.ref)
  if (p.realtime_port || initialize) await ensureProjectRealtime(p)
  const deployments = await sql<
    { id: string; source: EdgeSource[]; entrypoint_path: string; import_map_path: string | null }[]
  >`select d.id,d.source,d.entrypoint_path,f.import_map_path from openstead.edge_deployments d join openstead.edge_functions f on f.active_deployment=d.id where f.project_ref=${p.ref} and f.status='ACTIVE'`
  if (!deployments.length) return
  const containers = (
    await docker([
      'ps',
      '-a',
      '--filter',
      `label=openstead.project=${p.ref}`,
      '--format',
      '{{.Names}}',
    ])
  ).split('\n')
  for (const d of deployments) {
    const name = `openstead-project-${p.ref}-edge-${d.id}`
    let port: number
    if (containers.includes(name)) {
      await docker(['start', name])
      port = Number((await docker(['port', name, '9000/tcp'])).split(':').at(-1))
      await waitForEdgeDeployment(port)
    } else
      port = await startEdgeDeployment(
        p,
        d.id,
        d.source,
        d.entrypoint_path,
        d.import_map_path ?? undefined
      )
    await sql`update openstead.edge_deployments set port=${port} where id=${d.id}`
  }
}
