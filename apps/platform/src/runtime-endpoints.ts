import { runtimeProjectScope } from './runtime-project-scope.ts'
import { z } from 'zod'
import { sql } from './database.ts'
import { docker } from './project-runtime.ts'

const container = z.object({
  Name: z.string(),
  Config: z.object({ Labels: z.record(z.string()).nullable() }),
  State: z.object({ Running: z.boolean() }),
  NetworkSettings: z.object({
    Ports: z.record(
      z
        .array(
          z.object({ HostIp: z.string(), HostPort: z.coerce.number().int().min(1024).max(65535) })
        )
        .nullable()
    ),
  }),
})

export function ownedRuntimePort(value: unknown, ref: string, name: string, port: number) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  const [record] = z.array(container).length(1).parse(value)
  if (record.Name !== '/' + name || record.Config.Labels?.['openstead.project'] !== ref)
    throw Error('Runtime endpoint ownership does not match the project.')
  if (!record.State.Running) return null
  const bindings = record.NetworkSettings.Ports[port + '/tcp']
  if (!bindings?.length) return null
  if (bindings.length !== 1 || bindings[0].HostIp !== '127.0.0.1')
    throw Error('Project services must bind only to loopback.')
  return bindings[0].HostPort
}

export async function reconcileRuntimeEndpoints() {
  if (process.env.OPENSTEAD_PROJECT_PROVISIONER !== 'host') return
  const existing = new Set((await docker(['ps', '-a', '--format', '{{.Names}}'])).split('\n'))
  const projects = await sql<
    { ref: string }[]
  >`select ref from openstead.projects where status='ACTIVE_HEALTHY' and ${runtimeProjectScope('ref')}`
  for (const project of projects) {
    const ref = z
      .string()
      .regex(/^[a-f0-9]{20}$/)
      .parse(project.ref)
    const read = async (suffix: string, port: number) => {
      const name = `openstead-project-${ref}-${suffix}`
      if (!existing.has(name)) return null
      return ownedRuntimePort(JSON.parse(await docker(['inspect', name])), ref, name, port)
    }
    const [db, rest, auth, storage, storageAdmin, realtime] = await Promise.all([
      read('db', 5432),
      read('rest', 3000),
      read('auth', 9999),
      read('storage', 5000),
      read('storage', 5001),
      read('realtime', 4000),
    ])
    await sql`update openstead.projects set db_port=${db},rest_port=${rest},auth_port=${auth},storage_port=${storage},storage_admin_port=${storageAdmin},realtime_port=${realtime} where ref=${ref} and status='ACTIVE_HEALTHY'`
  }
}
