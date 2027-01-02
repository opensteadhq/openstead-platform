import { randomUUID, createHash } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { sql } from './database.ts'
import {
  startEdgeDeployment,
  removeEdgeDeployment,
  edgeFile,
  edgeSlug,
  type EdgeSource,
} from './project-edge-runtime.ts'
export const projectEdge = new Hono<Env>()
type FunctionRow = {
  id: string
  project_ref: string
  slug: string
  name: string
  version: number
  status: string
  verify_jwt: boolean
  entrypoint_path: string
  import_map_path: string | null
  active_deployment: string | null
  created_at: Date
  updated_at: Date
}
const metadataSchema = z
  .object({
    entrypoint_path: edgeFile,
    import_map_path: edgeFile.optional(),
    static_patterns: z.array(z.string().max(255)).max(100).optional(),
    verify_jwt: z.boolean().optional(),
    name: z.string().min(1).max(100).optional(),
  })
  .strict()
async function access(c: Context<Env>, write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: c.get('cliMfaError') ?? 'Complete MFA verification.' })
  if (p.status !== 'ACTIVE_HEALTHY' || !p.runtime_secrets)
    throw new HTTPException(503, { message: 'Project is not ready.' })
  return p
}
function view(f: FunctionRow) {
  const { project_ref, active_deployment, ...rest } = f
  return {
    ...rest,
    created_at: new Date(f.created_at).getTime(),
    updated_at: new Date(f.updated_at).getTime(),
    import_map: Boolean(f.import_map_path),
  }
}
async function find(ref: string, slug: string) {
  const [f] = await sql<
    FunctionRow[]
  >`select * from openstead.edge_functions where project_ref=${ref} and slug=${edgeSlug.parse(slug)}`
  if (!f) throw new HTTPException(404, { message: 'Function not found.' })
  return f
}
projectEdge.get('/v1/projects/:ref/functions', authenticate, async (c) => {
  const p = await access(c),
    rows = await sql<
      FunctionRow[]
    >`select * from openstead.edge_functions where project_ref=${p.ref} order by created_at`
  return c.json(rows.map(view))
})
projectEdge.post('/v1/projects/:ref/functions/deploy', authenticate, async (c) => {
  const p = await access(c, true),
    slug = edgeSlug.parse(c.req.query('slug'))
  const form = await c.req.raw.formData(),
    metadata = metadataSchema.parse(JSON.parse(String(form.get('metadata'))))
  const files: EdgeSource[] = [],
    names = new Set<string>()
  let bytes = 0
  for (const item of form.getAll('file')) {
    if (typeof item === 'string')
      throw new HTTPException(400, { message: 'Upload function files.' })
    const name = edgeFile.parse(item.name)
    bytes += item.size
    if (names.has(name) || bytes > 8 * 1024 * 1024 || files.length >= 100)
      throw new HTTPException(400, {
        message: 'Function files exceed deployment limits or contain duplicate names.',
      })
    names.add(name)
    files.push({ name, content: await item.text() })
  }
  if (
    !names.has(metadata.entrypoint_path) ||
    (metadata.import_map_path && !names.has(metadata.import_map_path))
  )
    throw new HTTPException(400, {
      message: 'Entrypoint and import map must be included in the deployment.',
    })
  const deployment = randomUUID()
  let port: number | undefined,
    previous: string | null = null
  try {
    const result = await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${p.ref}),hashtext('edge-deploy'))`
      const [old] = await tx<
        FunctionRow[]
      >`select * from openstead.edge_functions where project_ref=${p.ref} and slug=${slug} for update`
      if (!old) {
        const [count] =
          await tx`select count(*)::int as count from openstead.edge_functions where project_ref=${p.ref}`
        if (count.count >= 5)
          throw new HTTPException(409, {
            message: 'The development runtime supports five functions per project.',
          })
      }
      const id = old?.id ?? randomUUID(),
        version = (old?.version ?? 0) + 1
      previous = old?.active_deployment ?? null
      port = await startEdgeDeployment(
        p,
        deployment,
        files,
        metadata.entrypoint_path,
        metadata.import_map_path
      )
      const hash = createHash('sha256').update(JSON.stringify(files)).digest('hex')
      const [row] = await tx<
        FunctionRow[]
      >`insert into openstead.edge_functions(id,project_ref,slug,name,version,verify_jwt,entrypoint_path,import_map_path,active_deployment) values(${id},${p.ref},${slug},${metadata.name ?? old?.name ?? slug},${version},${metadata.verify_jwt ?? old?.verify_jwt ?? true},${metadata.entrypoint_path},${metadata.import_map_path ?? null},${deployment}) on conflict(project_ref,slug) do update set name=excluded.name,version=excluded.version,verify_jwt=excluded.verify_jwt,entrypoint_path=excluded.entrypoint_path,import_map_path=excluded.import_map_path,active_deployment=excluded.active_deployment,updated_at=now() returning *`
      await tx`insert into openstead.edge_deployments(id,function_id,version,source,entrypoint_path,source_sha256,port) values(${deployment},${id},${version},${tx.json(files)},${metadata.entrypoint_path},${hash},${port})`
      await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.function_deployed',${tx.json({ project_ref: p.ref, slug, version })})`
      return row
    })
    if (previous) {
      try {
        await removeEdgeDeployment(p.ref, previous)
      } catch {
        console.error('Retired function deployment cleanup will need retry.')
      }
    }
    return c.json(view(result), 201)
  } catch (error) {
    if (port) {
      const [active] =
        await sql`select 1 from openstead.edge_functions where active_deployment=${deployment}`
      if (!active) await removeEdgeDeployment(p.ref, deployment)
    }
    if (error instanceof Error && /source did not pass runtime validation/.test(error.message))
      throw new HTTPException(400, {
        message:
          'Function source did not pass runtime validation. The previous deployment remains active.',
      })
    throw error
  }
})
projectEdge.get('/v1/projects/:ref/functions/:slug', authenticate, async (c) => {
  const p = await access(c)
  return c.json(view(await find(p.ref, c.req.param('slug'))))
})
projectEdge.get('/v1/projects/:ref/functions/:slug/body', authenticate, async (c) => {
  const p = await access(c),
    f = await find(p.ref, c.req.param('slug'))
  const [d] = await sql<
    { source: EdgeSource[] }[]
  >`select source from openstead.edge_deployments where id=${f.active_deployment}`
  if (!d) throw new HTTPException(404, { message: 'Function deployment not found.' })
  const form = new FormData()
  form.set('metadata', JSON.stringify({ deno2_entrypoint_path: f.entrypoint_path }))
  for (const file of d.source)
    form.append('file', new Blob([file.content], { type: 'text/plain' }), file.name)
  return new Response(form, { headers: { 'Cache-Control': 'no-store' } })
})
projectEdge.patch('/v1/projects/:ref/functions/:slug', authenticate, async (c) => {
  const p = await access(c, true),
    f = await find(p.ref, c.req.param('slug'))
  const body = z
    .object({
      name: z.string().min(1).max(100).optional(),
      verify_jwt: z.boolean().optional(),
      import_map: z.boolean().optional(),
    })
    .strict()
    .parse(await c.req.json())
  if (body.import_map !== undefined && body.import_map !== Boolean(f.import_map_path))
    throw new HTTPException(400, {
      message: 'Deploy the function with its import map to change this setting.',
    })
  const [row] = await sql<
    FunctionRow[]
  >`update openstead.edge_functions set name=coalesce(${body.name ?? null},name),verify_jwt=coalesce(${body.verify_jwt ?? null},verify_jwt),updated_at=now() where id=${f.id} returning *`
  return c.json(view(row))
})
projectEdge.delete('/v1/projects/:ref/functions/:slug', authenticate, async (c) => {
  const p = await access(c, true),
    f = await find(p.ref, c.req.param('slug'))
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${p.ref}),hashtext('edge-deploy'))`
    const rows = await tx<
      { id: string }[]
    >`select id from openstead.edge_deployments where function_id=${f.id}`
    for (const d of rows) await removeEdgeDeployment(p.ref, d.id)
    await tx`delete from openstead.edge_functions where id=${f.id}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.function_deleted',${tx.json({ project_ref: p.ref, slug: f.slug })})`
  })
  return c.body(null, 204)
})
