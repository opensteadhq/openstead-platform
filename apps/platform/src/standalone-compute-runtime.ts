import { runtimeProjectScope } from './runtime-project-scope.ts'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile, rm } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { z } from 'zod'
import { sql } from './database.ts'
import {
  docker,
  openRuntimeSecrets,
  runtimeSettings,
  type RuntimeProject,
} from './project-runtime.ts'
import { engineImage, validateEngineImage } from './project-engine-source.ts'
import { runtimeApiKey } from './project-gateway.ts'
import { computeLog, collectComputeOutput } from './standalone-compute-logs.ts'
export const computeName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/)
export const computeSpec = z
  .object({
    runtime: z.enum(['deno', 'node', 'dockerfile']).default('deno'),
    size: z.enum(['2gb-1vcpu', '4gb-2vcpu']),
    exposure: z.enum(['public', 'private']),
    instances: z.number().int().min(1).max(4),
    secrets_scope: z
      .union([
        z.enum(['all', 'supabase', 'none']),
        z.array(z.object({ secret_name: z.string() })).max(100),
      ])
      .nullable()
      .optional(),
  })
  .strict()
export type ComputeSpec = z.infer<typeof computeSpec>
export type ComputeContainer = { name: string; port: number | null }
export type ComputeRow = {
  id: string
  project_ref: string
  name: string
  spec: ComputeSpec
  source: { name: string; content: string }[]
  state: 'building' | 'active' | 'failed' | 'deleting'
  generation: string
  active_generation: string | null
  active_spec: ComputeSpec | null
  containers: ComputeContainer[]
  error: string | null
  secret_fingerprint: string | null
}
export const computeRoot = resolve(
  process.env.OPENSTEAD_COMPUTE_DIR ?? join(homedir(), '.local/share/openstead/compute')
)
export async function computeEnvironment(p: RuntimeProject, spec: ComputeSpec) {
  const secret = openRuntimeSecrets(p.runtime_secrets!),
    scope = spec.secrets_scope ?? 'all'
  const standard = {
    OPENSTEAD_URL: `http://host.docker.internal:8083/project/${p.ref}`,
    OPENSTEAD_ANON_KEY: await runtimeApiKey(p.ref, 'anon', secret.jwtSecret),
    OPENSTEAD_SERVICE_ROLE_KEY: await runtimeApiKey(p.ref, 'service_role', secret.jwtSecret),
  }
  const compatible = {
    ...standard,
    SUPABASE_URL: standard.OPENSTEAD_URL,
    SUPABASE_ANON_KEY: standard.OPENSTEAD_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: standard.OPENSTEAD_SERVICE_ROLE_KEY,
    OPENSTEAD_REGION: p.region,
    SB_REGION: p.region,
  }
  const custom =
    scope === 'all'
      ? secret.edgeSecrets
      : Array.isArray(scope)
        ? Object.fromEntries(
            scope
              .map((s) => [s.secret_name, secret.edgeSecrets[s.secret_name]])
              .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          )
        : {}
  return { ...(scope === 'all' || scope === 'supabase' ? compatible : {}), ...custom }
}
async function startGeneration(row: ComputeRow, p: RuntimeProject) {
  const spec = computeSpec.parse(row.spec),
    directory = join(computeRoot, p.ref, row.generation),
    containers: ComputeContainer[] = []
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const environment = await computeEnvironment(p, spec)
  try {
    for (const file of row.source) {
      const path = join(directory, file.name)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, file.content, { mode: 0o644 })
    }
    let image: string, command: string[]
    if (spec.runtime === 'deno') {
      image = validateEngineImage(
        'edge',
        JSON.parse(await docker(['image', 'inspect', engineImage('edge')]))
      )
      command = ['start', '--main-service', '/app', '-p', '8080']
      await writeFile(
        join(directory, 'index.ts'),
        `try { await import('./main.ts'); console.log('OPENSTEAD_COMPUTE_READY'); } catch(error) { console.error(error); Deno.exit(1); }\n`,
        { mode: 0o644 }
      )
    } else if (spec.runtime === 'node') {
      image = 'node:24-slim'
      await docker(['image', 'inspect', image])
      command = ['node', '/app/_openstead_boot.mjs']
      await writeFile(
        join(directory, '_openstead_boot.mjs'),
        `try { await import('./index.js'); console.log('OPENSTEAD_COMPUTE_READY'); } catch(error) { console.error(error); process.exit(1); }\n`,
        { mode: 0o644 }
      )
    } else {
      image = 'openstead-compute-build:' + row.generation
      await docker(['build', '--network', 'none', '--tag', image, directory])
      command = []
    }
    for (let i = 0; i < spec.instances; i++) {
      const name = `openstead-compute-${p.ref}-${row.generation}-${i}`
      await docker([
        'run',
        '-d',
        '--name',
        name,
        '--label',
        `openstead.compute=${row.id}`,
        '--label',
        `openstead.project=${p.ref}`,
        '--network',
        `openstead-project-${p.ref}`,
        '--restart',
        'unless-stopped',
        '--memory',
        spec.size.startsWith('4') ? '4g' : '2g',
        '--cpus',
        spec.size.startsWith('4') ? '2' : '1',
        '--pids-limit',
        '128',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--read-only',
        '--tmpfs',
        '/tmp:rw,nosuid,size=128m',
        '--log-opt',
        'max-size=10m',
        '--log-opt',
        'max-file=3',
        '-e',
        'PORT=8080',
        '-e',
        'DENO_DIR=/tmp/deno',
        '-v',
        directory + ':/app:ro',
        ...Object.entries(environment).flatMap(([key, value]) => ['-e', key + '=' + value]),
        '--workdir',
        '/app',
        ...(spec.exposure === 'public' ? ['-p', '127.0.0.1::8080'] : []),
        image,
        ...command,
      ])
      containers.push({ name, port: null })
      const item = containers.at(-1)!
      if (spec.exposure === 'public') {
        item.port = Number((await docker(['port', name, '8080/tcp'])).split(':').at(-1))
        let ready = false
        for (let n = 0; n < 40 && !ready; n++) {
          try {
            const response = await fetch(`http://127.0.0.1:${item.port}/`, {
              signal: AbortSignal.timeout(500),
            })
            await response.body?.cancel()
            ready = response.status < 500
          } catch {
            await new Promise((r) => setTimeout(r, 250))
          }
        }
        if (!ready) throw Error('Compute did not start its HTTP listener.')
      } else {
        await new Promise((r) => setTimeout(r, 1000))
        const [state] = JSON.parse(await docker(['inspect', name]))
        if (!state.State.Running) throw Error('Private Compute process exited during startup.')
        if (spec.runtime !== 'dockerfile') {
          const logs = await docker(['logs', name])
          if (!logs.includes('OPENSTEAD_COMPUTE_READY'))
            throw Error('Compute entrypoint did not finish startup.')
        }
      }
    }
    return containers
  } catch (error) {
    for (const c of containers) {
      await collectComputeOutput(
        p.ref,
        row.name,
        c.name,
        runtimeSettings.OPENSTEAD_DOCKER_CONTEXT,
        Object.values(environment)
      ).catch(() => {})
      await docker(['rm', '--force', c.name]).catch(() => {})
    }
    await rm(directory, { recursive: true, force: true })
    if (spec.runtime === 'dockerfile')
      await docker(['image', 'rm', 'openstead-compute-build:' + row.generation]).catch(() => {})
    throw error
  }
}
let running = false
export async function runStandaloneCompute() {
  if (running || runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker') return
  running = true
  const lock = await sql.reserve()
  let owns = false
  try {
    const [{ locked }] = await lock`select pg_try_advisory_lock(714058) as locked`
    if (!locked) return
    owns = true
    const rows = await sql<
      ComputeRow[]
    >`select * from openstead.compute_instances where ${runtimeProjectScope('project_ref')} order by updated_at`
    for (const row of rows) {
      const [p] = await sql<
        RuntimeProject[]
      >`select * from openstead.projects where ref=${row.project_ref}`
      if (!p?.runtime_secrets) continue
      const environment = await computeEnvironment(p, row.active_spec ?? row.spec)
      for (const c of row.containers)
        await collectComputeOutput(
          p.ref,
          row.name,
          c.name,
          runtimeSettings.OPENSTEAD_DOCKER_CONTEXT,
          Object.values(environment)
        ).catch(() => {})
      if (row.state === 'deleting' || p.status === 'REMOVED') {
        for (const c of row.containers) await docker(['rm', '--force', c.name]).catch(() => {})
        if (row.active_generation)
          await rm(join(computeRoot, p.ref, row.active_generation), {
            recursive: true,
            force: true,
          })
        if (row.active_generation && row.active_spec?.runtime === 'dockerfile')
          await docker(['image', 'rm', 'openstead-compute-build:' + row.active_generation]).catch(
            () => {}
          )
        await sql`delete from openstead.compute_instances where id=${row.id}`
        continue
      }
      if (p.status !== 'ACTIVE_HEALTHY') continue
      const fingerprint = createHash('sha256').update(JSON.stringify(environment)).digest('hex')
      if (
        row.state === 'active' &&
        row.secret_fingerprint &&
        row.secret_fingerprint !== fingerprint
      ) {
        await sql`update openstead.compute_instances set state='building',generation=${randomUUID()},updated_at=now() where id=${row.id} and state='active'`
        continue
      }
      if (row.state !== 'building') continue
      computeLog(p.ref, row.name, 'builds', 'Preparing Compute deployment.')
      try {
        const containers = await startGeneration(row, p)
        await sql`update openstead.compute_instances set state='active',active_generation=generation,active_spec=spec,containers=${sql.json(containers)},secret_fingerprint=${fingerprint},error=null,updated_at=now() where id=${row.id} and generation=${row.generation}`
        for (const c of row.containers) await docker(['rm', '--force', c.name]).catch(() => {})
        if (row.active_generation)
          await rm(join(computeRoot, p.ref, row.active_generation), {
            recursive: true,
            force: true,
          })
        if (row.active_generation && row.active_spec?.runtime === 'dockerfile')
          await docker(['image', 'rm', 'openstead-compute-build:' + row.active_generation]).catch(
            () => {}
          )
        computeLog(p.ref, row.name, 'builds', 'Compute deployment is active.')
      } catch (error) {
        await sql`update openstead.compute_instances set state='failed',error='Compute deployment failed. Inspect activity and runtime logs; the previous deployment is retained.',updated_at=now() where id=${row.id}`
        computeLog(
          p.ref,
          row.name,
          'builds',
          error instanceof Error ? error.message : 'Compute deployment failed.',
          'ERROR'
        )
      }
    }
  } finally {
    if (owns) await lock`select pg_advisory_unlock(714058)`
    lock.release()
    running = false
  }
}

async function removeCompute(ref: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  const containers = (
    await docker([
      'ps',
      '-a',
      '--filter',
      `label=openstead.project=${ref}`,
      '--format',
      '{{.Names}}',
    ])
  )
    .split('\n')
    .filter((name) => name.startsWith(`openstead-compute-${ref}-`))
  if (containers.length) await docker(['rm', '--force', ...containers])
  await rm(join(computeRoot, ref), { recursive: true, force: true })
  await sql`delete from openstead.compute_instances where project_ref=${ref}`
  await sql`delete from openstead.compute_uploads where project_ref=${ref}`
}
async function restoreCompute(ref: string) {
  const rows = await sql<
    ComputeRow[]
  >`select * from openstead.compute_instances where project_ref=${ref} and active_generation is not null`
  for (const row of rows) {
    for (const container of row.containers) {
      await docker(['start', container.name])
      if (container.port)
        container.port = Number(
          (await docker(['port', container.name, '8080/tcp'])).split(':').at(-1)
        )
    }
    await sql`update openstead.compute_instances set containers=${sql.json(row.containers)} where id=${row.id}`
  }
}

async function withComputeLock(action: () => Promise<void>) {
  const lock = await sql.reserve()
  try {
    await lock`select pg_advisory_lock(714058)`
    await action()
  } finally {
    await lock`select pg_advisory_unlock(714058)`
    lock.release()
  }
}
export const removeProjectCompute = (ref: string) => withComputeLock(() => removeCompute(ref))
export const restoreProjectCompute = (ref: string) => withComputeLock(() => restoreCompute(ref))
