import { productionNetwork } from './production-network.ts'
import { createHash, randomUUID } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { runtimeApiKey } from './project-gateway.ts'
import { openRuntimeSecrets, sealRuntimeSecrets } from './project-runtime.ts'
import {
  startEdgeDeployment,
  removeEdgeDeployment,
  type EdgeSource,
} from './project-edge-runtime.ts'

export const projectEdgeSecrets = new Hono<Env>()
export const edgeSecretName = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine(
    (name) =>
      !/^(SUPABASE_|OPENSTEAD_|FUNCTION_|DENO_|SB_)/i.test(name) &&
      !['PATH', 'HOME', 'LD_PRELOAD', 'NODE_OPTIONS'].includes(name.toUpperCase()),
    'This name is reserved for runtime configuration.'
  )
async function access(c: Context<Env>, write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (!['owner', 'administrator'].includes(p.role))
    throw new HTTPException(403, {
      message: 'Only organization owners and administrators can manage function secrets.',
    })
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (!p.runtime_secrets || p.status !== 'ACTIVE_HEALTHY')
    throw new HTTPException(409, { message: 'Wait for the project to be ready.' })
  return p
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
projectEdgeSecrets.get('/v1/projects/:ref/secrets', authenticate, async (c) => {
  const p = await access(c)
  const runtime = openRuntimeSecrets(p.runtime_secrets!)
  const url =
    process.env.NODE_ENV === 'production'
      ? `${productionNetwork.OPENSTEAD_PUBLIC_API_URL}/project/${p.ref}`
      : `http://host.docker.internal:8083/project/${p.ref}`
  const anon = await runtimeApiKey(p.ref, 'anon', runtime.jwtSecret)
  const service = await runtimeApiKey(p.ref, 'service_role', runtime.jwtSecret)
  const db = `postgresql://postgres:${encodeURIComponent(runtime.password)}@openstead-project-${p.ref}-db:5432/postgres`
  const secrets = {
    ...runtime.edgeSecrets,
    OPENSTEAD_URL: url,
    OPENSTEAD_DB_URL: db,
    OPENSTEAD_ANON_KEY: anon,
    OPENSTEAD_SERVICE_ROLE_KEY: service,
    SUPABASE_URL: url,
    SUPABASE_DB_URL: db,
    SUPABASE_ANON_KEY: anon,
    SUPABASE_SERVICE_ROLE_KEY: service,
    SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: anon }),
    SUPABASE_SECRET_KEYS: JSON.stringify({ default: service }),
  }
  return c.json(
    Object.entries(secrets)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, value]) => ({
        name,
        value: digest(value),
        updated_at: runtime.edgeSecretUpdatedAt[name],
      })),
    200,
    { 'Cache-Control': 'no-store' }
  )
})
async function change(c: Context<Env>, remove: boolean) {
  const p = await access(c, true)
  const body = remove
    ? z
        .array(edgeSecretName)
        .min(1)
        .max(100)
        .parse(await c.req.json())
        .map((name) => ({ name, value: '' }))
    : z
        .array(z.object({ name: edgeSecretName, value: z.string().max(32768) }).strict())
        .min(1)
        .max(100)
        .parse(await c.req.json())
  if (new Set(body.map((item) => item.name)).size !== body.length)
    throw new HTTPException(400, { message: 'Secret names must be unique.' })
  const started: string[] = [],
    previous: string[] = []
  try {
    await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${p.ref}),hashtext('edge-deploy'))`
      const [current] = await tx<
        { runtime_secrets: string }[]
      >`select runtime_secrets from openstead.projects where ref=${p.ref} for update`
      const secret = openRuntimeSecrets(current.runtime_secrets)
      for (const item of body) {
        if (remove) {
          delete secret.edgeSecrets[item.name]
          delete secret.edgeSecretUpdatedAt[item.name]
        } else {
          secret.edgeSecrets[item.name] = item.value
          secret.edgeSecretUpdatedAt[item.name] = new Date().toISOString()
        }
      }
      if (Object.keys(secret.edgeSecrets).length > 100)
        throw new HTTPException(400, { message: 'A project can contain up to 100 custom secrets.' })
      const sealed = sealRuntimeSecrets(secret)
      const functions = await tx<
        {
          id: string
          version: number
          active_deployment: string
          source: EdgeSource[]
          entrypoint_path: string
          import_map_path: string | null
        }[]
      >`select f.id,f.version,f.active_deployment,d.source,f.entrypoint_path,f.import_map_path from openstead.edge_functions f join openstead.edge_deployments d on d.id=f.active_deployment where f.project_ref=${p.ref} and f.status='ACTIVE' order by f.id`
      for (const f of functions) {
        const id = randomUUID()
        const port = await startEdgeDeployment(
          { ...p, runtime_secrets: sealed },
          id,
          f.source,
          f.entrypoint_path,
          f.import_map_path ?? undefined
        )
        started.push(id)
        previous.push(f.active_deployment)
        await tx`insert into openstead.edge_deployments(id,function_id,version,source,entrypoint_path,source_sha256,port) values(${id},${f.id},${f.version + 1},${tx.json(f.source)},${f.entrypoint_path},${digest(JSON.stringify(f.source))},${port})`
        await tx`update openstead.edge_functions set active_deployment=${id},version=version+1,updated_at=now() where id=${f.id}`
      }
      await tx`update openstead.projects set runtime_secrets=${sealed} where ref=${p.ref}`
      await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},${remove ? 'project.function_secrets_deleted' : 'project.function_secrets_updated'},${tx.json({ project_ref: p.ref, names: body.map((item) => item.name) })})`
    })
  } catch (error) {
    for (const id of started) await removeEdgeDeployment(p.ref, id).catch(() => {})
    throw error
  }
  for (const id of previous) await removeEdgeDeployment(p.ref, id).catch(() => {})
  return c.body(null, 204)
}
projectEdgeSecrets.post('/v1/projects/:ref/secrets', authenticate, (c) => change(c, false))
projectEdgeSecrets.delete('/v1/projects/:ref/secrets', authenticate, (c) => change(c, true))
