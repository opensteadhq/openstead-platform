import { runtimeProjectScope } from './runtime-project-scope.ts'
import { syncReplicaApiConfig } from './project-replica-runtime.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import postgres from 'postgres'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import {
  docker,
  openRuntimeSecrets,
  sealRuntimeSecrets,
  runtimePorts,
  type RuntimeProject,
} from './project-runtime.ts'
const list = z
  .string()
  .max(1000)
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  )
  .pipe(z.array(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/)).max(16))
  .refine(
    (v) =>
      v.every(
        (s) =>
          !s.startsWith('pg_') &&
          !s.startsWith('openstead_') &&
          !['auth', 'storage', 'information_schema', 'supabase_migrations', 'unexposed'].includes(s)
      ),
    'Internal schemas cannot be exposed.'
  )
const configSchema = z
  .object({
    db_schema: list.transform((v) => [...new Set(v)].join(',')),
    db_extra_search_path: list.transform((v) => [...new Set(v)].join(',')),
    max_rows: z.number().int().min(1).max(1000000),
    db_pool: z.number().int().min(1).max(10).default(10),
  })
  .strict()
export type ApiConfig = {
  db_schema: string
  db_extra_search_path: string
  max_rows: number
  db_pool: number
}
export const projectApiConfig = new Hono<Env>()
export async function desiredConfig(p: RuntimeProject): Promise<ApiConfig> {
  const secret = p.runtime_secrets ? openRuntimeSecrets(p.runtime_secrets) : null
  const initial = {
    db_schema: secret?.dataApi ? 'public' : '',
    db_extra_search_path: 'public',
    max_rows: 1000,
    db_pool: 10,
  }
  const [row] =
    await sql`insert into openstead.project_api_config(project_ref,desired) values(${p.ref},${sql.json(initial)}) on conflict(project_ref) do update set project_ref=excluded.project_ref returning desired`
  return row.desired as ApiConfig
}
async function actualConfig(ref: string) {
  const name =
    'openstead-project-' +
    z
      .string()
      .regex(/^[a-f0-9]{20}$/)
      .parse(ref) +
    '-rest'
  const containers = await docker(['ps', '-a', '--format', '{{.Names}}'])
  if (!containers.split('\n').includes(name)) return null
  const raw = JSON.parse(
    await docker([
      'inspect',
      '--format',
      '{{json .Config.Env}}',
      'openstead-project-' +
        z
          .string()
          .regex(/^[a-f0-9]{20}$/)
          .parse(ref) +
        '-rest',
    ])
  ) as string[]
  const env = Object.fromEntries(
    raw.map((v) => {
      const i = v.indexOf('=')
      return [v.slice(0, i), v.slice(i + 1)]
    })
  )
  return {
    db_schema: env.PGRST_DB_SCHEMAS === 'unexposed' ? '' : (env.PGRST_DB_SCHEMAS ?? 'public'),
    db_extra_search_path: env.PGRST_DB_EXTRA_SEARCH_PATH ?? 'public',
    max_rows: Number(env.PGRST_DB_MAX_ROWS ?? -1),
    db_pool: Number(env.PGRST_DB_POOL ?? 10),
  }
}
export async function applyApiConfig(p: RuntimeProject, config: ApiConfig) {
  if (!p.runtime_secrets || !p.db_port) throw Error('Runtime unavailable')
  const ref = z
      .string()
      .regex(/^[a-f0-9]{20}$/)
      .parse(p.ref),
    base = 'openstead-project-' + ref,
    secret = openRuntimeSecrets(p.runtime_secrets)
  const admin = postgres({
    host: '127.0.0.1',
    port: p.db_port,
    username: 'openstead_admin',
    password: secret.adminPassword,
    database: 'postgres',
    max: 1,
    connect_timeout: 3,
    connection: { statement_timeout: 5000, event_triggers: 'off' },
  })
  try {
    const names = [
      ...new Set((config.db_schema + ',' + config.db_extra_search_path).split(',').filter(Boolean)),
    ]
    const schemas = await admin`select nspname from pg_namespace where nspname=any(${names})`
    if (names.some((name) => !schemas.some((s) => s.nspname === name)))
      throw new HTTPException(400, { message: 'Select schemas that exist in this project.' })
    await admin`create schema if not exists unexposed`
    await admin`grant usage on schema unexposed to anon,authenticated,service_role`
  } finally {
    await admin.end()
  }
  const current = await actualConfig(ref)
  const changed =
    !current ||
    current.db_schema !== config.db_schema ||
    current.db_extra_search_path !== config.db_extra_search_path ||
    current.max_rows !== config.max_rows ||
    current.db_pool !== config.db_pool
  if (
    !current ||
    current.db_schema !== config.db_schema ||
    current.db_extra_search_path !== config.db_extra_search_path ||
    current.max_rows !== config.max_rows ||
    current.db_pool !== config.db_pool
  ) {
    const temp = await mkdtemp(join(tmpdir(), 'openstead-api-config-'))
    try {
      const file = join(temp, 'runtime.env')
      await writeFile(
        file,
        `PGRST_DB_URI=postgresql://authenticator:${secret.authenticatorPassword}@${base}-db:5432/postgres\nPGRST_DB_SCHEMAS=${config.db_schema || 'unexposed'}\nPGRST_DB_EXTRA_SEARCH_PATH=${config.db_extra_search_path}\nPGRST_DB_MAX_ROWS=${config.max_rows}\nPGRST_DB_POOL=${config.db_pool}\nPGRST_DB_ANON_ROLE=anon\nPGRST_JWT_SECRET=${secret.jwtSecret}\nPGRST_SERVER_PORT=3000\n`,
        { mode: 0o600 }
      )
      if (current) await docker(['rm', '--force', base + '-rest'])
      await docker([
        'run',
        '-d',
        '--name',
        base + '-rest',
        '--label',
        `openstead.project=${ref}`,
        '--network',
        base,
        '--memory',
        '128m',
        '--cpus',
        '0.25',
        '--pids-limit',
        '64',
        '--restart',
        'unless-stopped',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--env-file',
        file,
        '-p',
        '127.0.0.1::3000',
        'postgrest/postgrest:v13.0.7',
      ])
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
  const ports = await runtimePorts(ref)
  let ready = false
  for (let i = 0; i < 40 && !ready; i++) {
    try {
      ready = (
        await fetch(`http://127.0.0.1:${ports.restPort}/`, { signal: AbortSignal.timeout(1000) })
      ).ok
    } catch {}
    if (!ready) await new Promise((r) => setTimeout(r, 250))
  }
  if (!ready) throw Error('Data API readiness deadline')
  if (p.rest_port !== ports.restPort || secret.dataApi !== !!config.db_schema)
    await sql`update openstead.projects set rest_port=${ports.restPort},runtime_secrets=${sealRuntimeSecrets({ ...secret, dataApi: !!config.db_schema })},updated_at=now() where ref=${ref}`
  await sql`update openstead.project_api_config set applied=${sql.json(config)},last_error=null,reconciled_at=now() where project_ref=${ref}`
  if (changed) await syncReplicaApiConfig(ref)
}
projectApiConfig.get('/platform/projects/:ref/config/postgrest', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  return c.json(await desiredConfig(p))
})
projectApiConfig.patch('/platform/projects/:ref/config/postgrest', authenticate, async (c) => {
  const body = configSchema.parse(await c.req.json())
  const p = await projectAccess(c.get('account').id, c.req.param('ref'), true)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  const reserved = await sql.reserve()
  let locked = false
  try {
    const [lock] = await reserved`select pg_try_advisory_lock(714015) as locked`
    locked = lock.locked
    if (!locked)
      throw new HTTPException(409, {
        message: 'A runtime operation is in progress. Wait and try again.',
      })
    await sql.begin(async (tx) => {
      const [current] =
        await tx`select p.*,m.role,o.mfa_enforced from openstead.projects p join openstead.memberships m on m.organization_id=p.organization_id join openstead.organizations o on o.id=p.organization_id where p.ref=${p.ref} and m.user_id=${c.get('account').id} for update of p,m,o`
      if (
        !current ||
        current.organization_id !== p.organization_id ||
        !['owner', 'administrator'].includes(current.role)
      )
        throw new HTTPException(403, {
          message: 'Your project access changed. Refresh and try again.',
        })
      if (current.mfa_enforced && !c.get('mfaVerified'))
        throw new HTTPException(403, { message: 'Complete MFA verification.' })
      const [replicaOperation] =
        await tx`select 1 from openstead.project_replicas where project_ref=${p.ref} and operation is not null limit 1`
      if (replicaOperation)
        throw new HTTPException(409, { message: 'Wait for the replica operation to finish.' })
      if (current.status !== 'ACTIVE_HEALTHY')
        throw new HTTPException(409, {
          message:
            'Resume the project and wait for other operations to finish before changing API settings.',
        })
      await tx`select 1 from openstead.project_api_config where project_ref=${p.ref} for update`
      await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.api_config_update_requested',${tx.json({ project_ref: p.ref })})`
    })
    const current = await desiredConfig(p),
      next = { ...current, ...body }
    // Keep desired state for recovery if restarting the service fails.
    await sql`update openstead.project_api_config set desired=${sql.json(next)} where project_ref=${p.ref}`
    try {
      await applyApiConfig(p, next)
    } catch (error) {
      await sql`update openstead.project_api_config set desired=${sql.json(current)},last_error='The Data API settings could not be applied. Retry saving.' where project_ref=${p.ref}`
      if (error instanceof HTTPException) throw error
      throw new HTTPException(503, {
        message: 'The Data API settings could not be applied. Retry saving.',
      })
    }
    return c.json(next)
  } finally {
    if (locked) await reserved`select pg_advisory_unlock(714015)`
    reserved.release()
  }
})
let reconciling = false
export async function reconcileApiConfigs() {
  if (reconciling) return
  reconciling = true
  let reserved: Awaited<ReturnType<typeof sql.reserve>> | undefined
  let locked = false
  try {
    reserved = await sql.reserve()
    const [lock] = await reserved`select pg_try_advisory_lock(714015) as locked`
    locked = lock.locked
    if (!locked) return
    const projects = await sql<
      (RuntimeProject & { desired: ApiConfig })[]
    >`select p.*,c.desired from openstead.projects p join openstead.project_api_config c on c.project_ref=p.ref where p.status='ACTIVE_HEALTHY' and p.runtime_secrets is not null and ${runtimeProjectScope('p.ref')} limit 20`
    for (const p of projects) {
      try {
        await applyApiConfig(p, p.desired)
      } catch {
        await sql`update openstead.project_api_config set last_error='Runtime configuration could not be reconciled. Retry saving API settings.' where project_ref=${p.ref}`
      }
    }
  } finally {
    try {
      if (locked && reserved) await reserved`select pg_advisory_unlock(714015)`
    } finally {
      reserved?.release()
      reconciling = false
    }
  }
}
