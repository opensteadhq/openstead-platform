import { sql } from './database.ts'
import { productionNetwork } from './production-network.ts'
import { drainEdgeLogs } from './project-edge-log-collector.ts'
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import {
  docker,
  openRuntimeSecrets,
  runtimeSettings,
  type RuntimeProject,
} from './project-runtime.ts'
import { runtimeApiKey } from './project-api-key-token.ts'
import { engineImage, validateEngineImage } from './project-engine-source.ts'
export const edgeSlug = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/)
export const edgeFile = z
  .string()
  .min(1)
  .max(255)
  .refine(
    (v) =>
      !v.startsWith('/') &&
      !v.includes('\\') &&
      !v.includes('\0') &&
      v !== '_openstead_runtime.ts' &&
      v.split('/').every((p) => p !== '.' && p !== '..' && /^[a-zA-Z0-9_@. -]+$/.test(p))
  )
export const edgeRoot = resolve(
  process.env.OPENSTEAD_EDGE_DIR ?? join(homedir(), '.local/share/openstead/functions')
)
export type EdgeSource = { name: string; content: string }
async function getEdgeRuntimeImage() {
  return validateEngineImage(
    'edge',
    JSON.parse(await docker(['image', 'inspect', engineImage('edge')]))
  )
}

export async function checkProjectEdgeHealth(project: RuntimeProject) {
  if (project.status === 'INACTIVE' || runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER === 'disabled')
    return 'DISABLED'
  if (project.status === 'COMING_UP') return 'COMING_UP'
  if (project.status !== 'ACTIVE_HEALTHY') return 'UNHEALTHY'

  try {
    await getEdgeRuntimeImage()
    const deployments = await sql<{ port: number | null }[]>`
      select d.port
      from openstead.edge_functions f
      left join openstead.edge_deployments d on d.id = f.active_deployment
      where f.project_ref = ${project.ref} and f.status = 'ACTIVE'
    `
    const checks = await Promise.all(deployments.map(({ port }) => probeEdgeDeployment(port)))
    return checks.every(Boolean) ? 'ACTIVE_HEALTHY' : 'UNHEALTHY'
  } catch {
    return 'UNHEALTHY'
  }
}

export async function startEdgeDeployment(
  p: RuntimeProject,
  id: string,
  files: EdgeSource[],
  entrypoint: string,
  importMap?: string
) {
  if (!/^[a-f0-9]{20}$/.test(p.ref)) throw Error('Invalid project.')
  z.string().uuid().parse(id)
  edgeFile.parse(entrypoint)
  const image = await getEdgeRuntimeImage()
  const directory = join(edgeRoot, p.ref, id),
    name = `openstead-project-${p.ref}-edge-${id}`
  const secret = openRuntimeSecrets(p.runtime_secrets!)
  // Host deploys keep mounted sources private to the runtime service account.
  const runtimeUser =
    process.env.OPENSTEAD_PROJECT_PROVISIONER === 'host'
      ? ['--user', `${process.getuid!()}:${process.getgid!()}`]
      : []
  try {
    await mkdir(join(directory, 'source'), { recursive: true, mode: 0o700 })
    await mkdir(join(directory, 'main'), { recursive: true, mode: 0o700 })
    await mkdir(join(directory, 'events'), { recursive: true, mode: 0o700 })
    await writeFile(
      join(directory, 'events/index.ts'),
      await readFile(new URL('../runtime/edge-events.ts', import.meta.url)),
      { mode: 0o600 }
    )
    const main = await readFile(fileURLToPath(new URL('../runtime/edge-main.ts', import.meta.url)))
    await writeFile(join(directory, 'main/index.ts'), main, { mode: 0o600 })
    await writeFile(join(directory, 'main/secrets.json'), JSON.stringify(secret.edgeSecrets), {
      mode: 0o600,
    })
    for (const file of files) {
      edgeFile.parse(file.name)
      const path = join(directory, 'source', file.name)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, file.content, { mode: 0o600 })
    }
    await writeFile(
      join(directory, 'source', '_openstead_runtime.ts'),
      `const module = await import(${JSON.stringify('./' + entrypoint)});\nif(typeof module.default === 'function') Deno.serve(module.default);\nelse if(typeof module.default?.fetch === 'function') Deno.serve(module.default.fetch);\n`,
      { mode: 0o600 }
    )
    try {
      await docker([
        'run',
        '--rm',
        ...runtimeUser,
        '--network',
        `openstead-project-${p.ref}`,
        '--memory',
        '384m',
        '--cpus',
        '0.5',
        '--pids-limit',
        '128',
        '--read-only',
        '--tmpfs',
        '/tmp:rw,size=128m',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '-e',
        'DENO_DIR=/tmp/deno',
        '-v',
        `${directory}/source:/functions/source:ro`,
        image,
        'bundle',
        '--entrypoint',
        `/functions/source/${entrypoint}`,
        '--output',
        '/tmp/function.eszip',
        '--timeout',
        '20',
      ])
    } catch {
      throw Error('Function source did not pass runtime validation.')
    }
    const url =
      process.env.NODE_ENV === 'production'
        ? `${productionNetwork.OPENSTEAD_PUBLIC_API_URL}/project/${p.ref}`
        : `http://host.docker.internal:8083/project/${p.ref}`
    const env = {
      DENO_DIR: '/tmp/deno',
      FUNCTION_ENTRYPOINT: entrypoint,
      ...(importMap ? { FUNCTION_IMPORT_MAP: edgeFile.parse(importMap) } : {}),
      OPENSTEAD_URL: url,
      SUPABASE_URL: url,
      OPENSTEAD_DB_URL: `postgresql://postgres:${encodeURIComponent(secret.password)}@openstead-project-${p.ref}-db:5432/postgres`,
      SUPABASE_DB_URL: `postgresql://postgres:${encodeURIComponent(secret.password)}@openstead-project-${p.ref}-db:5432/postgres`,
      SB_REGION: p.region,
      SB_EXECUTION_ID: id,
      DENO_DEPLOYMENT_ID: id,
      OPENSTEAD_ANON_KEY: await runtimeApiKey(p.ref, 'anon', secret.jwtSecret),
      SUPABASE_ANON_KEY: await runtimeApiKey(p.ref, 'anon', secret.jwtSecret),
      SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({
        default: await runtimeApiKey(p.ref, 'anon', secret.jwtSecret),
      }),
      SUPABASE_SECRET_KEYS: JSON.stringify({
        default: await runtimeApiKey(p.ref, 'service_role', secret.jwtSecret),
      }),
      OPENSTEAD_SERVICE_ROLE_KEY: await runtimeApiKey(p.ref, 'service_role', secret.jwtSecret),
      OPENSTEAD_REGION: p.region,
      OPENSTEAD_EXECUTION_ID: id,
      SUPABASE_SERVICE_ROLE_KEY: await runtimeApiKey(p.ref, 'service_role', secret.jwtSecret),
    }
    const envFile = join(directory, 'runtime.env')
    await writeFile(
      envFile,
      Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n') + '\n',
      { mode: 0o600 }
    )
    await docker([
      'run',
      '-d',
      ...runtimeUser,
      '--name',
      name,
      '--label',
      `openstead.project=${p.ref}`,
      '--label',
      `openstead.deployment=${id}`,
      '--network',
      `openstead-project-${p.ref}`,
      '--restart',
      'unless-stopped',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,nosuid,size=128m',
      '--memory',
      '256m',
      '--cpus',
      '0.5',
      '--pids-limit',
      '128',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--log-opt',
      'max-size=10m',
      '--log-opt',
      'max-file=3',
      '--env-file',
      envFile,
      '-v',
      `${directory}/main:/functions/main:ro`,
      '-v',
      `${directory}/events:/functions/events:ro`,
      '-v',
      `${directory}/source:/functions/source:ro`,
      '-p',
      '127.0.0.1::9000',
      image,
      'start',
      '--main-service',
      '/functions/main',
      '--event-worker',
      '/functions/events',
      '--policy',
      'per_worker',
      '-p',
      '9000',
    ])
    const port = Number((await docker(['port', name, '9000/tcp'])).split(':').at(-1))
    await waitForEdgeDeployment(port)
    await rm(envFile, { force: true })
    return port
  } catch (error) {
    try {
      await docker(['rm', '--force', name])
    } catch {}
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
async function probeEdgeDeployment(port: number | null) {
  if (!port) return false
  try {
    const response = await fetch(`http://127.0.0.1:${port}/_internal/health`, {
      signal: AbortSignal.timeout(1000),
    })
    await response.body?.cancel()
    return response.ok
  } catch {
    return false
  }
}

export async function waitForEdgeDeployment(port: number) {
  let ready = false
  for (let i = 0; i < 60 && !ready; i++) {
    ready = await probeEdgeDeployment(port)
    if (!ready) await new Promise((r) => setTimeout(r, 300))
  }
  if (!ready) throw Error('Function failed validation. The previous deployment remains active.')
  const validation = await fetch(`http://127.0.0.1:${port}/_internal/ready`, {
    signal: AbortSignal.timeout(45000),
  })
  if (!validation.ok) throw Error('Function source did not pass runtime validation.')
}
export async function removeEdgeDeployment(ref: string, id: string) {
  if (!/^[a-f0-9]{20}$/.test(ref)) throw Error('Invalid project.')
  z.string().uuid().parse(id)
  try {
    await drainEdgeLogs(ref, id, runtimeSettings.OPENSTEAD_DOCKER_CONTEXT)
  } catch (error) {
    // Previous generations may already have been removed after a secret rotation.
    if (!/No such (container|object)/i.test(String(error))) throw error
  }
  try {
    await docker(['rm', '--force', `openstead-project-${ref}-edge-${id}`])
  } catch (error) {
    if (!String(error).includes('No such container')) throw error
  }
  await rm(join(edgeRoot, ref, id), { recursive: true, force: true })
}
