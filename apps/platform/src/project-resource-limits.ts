import { runtimeProjectScope } from './runtime-project-scope.ts'
import { z } from 'zod'
import { sql } from './database.ts'
import { docker, runtimeSettings } from './project-runtime.ts'
import { COMPUTE_SIZES, sizeSchema } from './project-compute-catalog.ts'
import { HA_MEMORY } from './project-ha.ts'

export function resourceLimits(size: string, highAvailability = false) {
  const compute = COMPUTE_SIZES[sizeSchema.parse(size)]
  return {
    memory: highAvailability ? HA_MEMORY : compute.memory,
    cpus: highAvailability ? 2 : compute.cpus,
    pids: highAvailability ? 512 : 128,
  }
}
export async function applyContainerResourceLimits(
  ref: string,
  owner: string,
  limits: ReturnType<typeof resourceLimits>
) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(owner)
  const name = `openstead-project-${ref}-db`
  const [container] = JSON.parse(await docker(['inspect', name]))
  if (container.Config.Labels?.['openstead.project'] !== owner)
    throw new Error('Container ownership does not match the project.')
  if (!container.State.Running) return
  const current = container.HostConfig
  const cpus =
    current.NanoCpus / 1e9 ||
    (current.CpuPeriod > 0 && current.CpuQuota > 0 ? current.CpuQuota / current.CpuPeriod : 0)
  if (
    current.Memory === limits.memory &&
    cpus === limits.cpus &&
    current.PidsLimit === limits.pids &&
    current.MemorySwap === limits.memory * 2
  )
    return
  await docker([
    'update',
    '--memory',
    String(limits.memory),
    '--memory-swap',
    String(limits.memory * 2),
    '--cpus',
    String(limits.cpus),
    '--pids-limit',
    String(limits.pids),
    name,
  ])
  const [updated] = JSON.parse(await docker(['inspect', name]))
  const actual = updated.HostConfig
  if (
    actual.Memory !== limits.memory ||
    actual.NanoCpus !== limits.cpus * 1e9 ||
    actual.PidsLimit !== limits.pids ||
    actual.MemorySwap !== limits.memory * 2
  )
    throw new Error('Resource limits could not be verified.')
}
export async function reconcileProjectResourceLimits() {
  if (runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker') return
  for (const project of await sql`select ref from openstead.projects where status='ACTIVE_HEALTHY' and ${runtimeProjectScope('ref')}`) {
    try {
      await sql.begin(async (tx) => {
        const [p] =
          await tx`select ref,compute_size,high_availability from openstead.projects where ref=${project.ref} and status='ACTIVE_HEALTHY' for update skip locked`
        if (!p) return
        const limits = resourceLimits(p.compute_size, p.high_availability)
        await applyContainerResourceLimits(p.ref, p.ref, limits)
        const replicas =
          await tx`select identifier from openstead.project_replicas where project_ref=${p.ref} and status='ACTIVE_HEALTHY'`
        for (const replica of replicas)
          await applyContainerResourceLimits(
            replica.identifier,
            p.ref,
            resourceLimits(p.compute_size)
          )
      })
    } catch {
      console.error('Project resource limits could not be reconciled; retrying.')
    }
  }
}
