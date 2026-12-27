import { runtimeProjectScope } from './runtime-project-scope.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, randomToken, tokenHash, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { docker } from './project-runtime.ts'
import { config } from './config.ts'
import { edgeFile } from './project-edge-runtime.ts'
import { computeName, computeSpec, type ComputeRow } from './standalone-compute-runtime.ts'
import { computeLog, readComputeLogs } from './standalone-compute-logs.ts'
export const standaloneCompute = new Hono<Env>()
const path = '/v2/projects/:ref/compute'
async function access(c: import('hono').Context<Env>, write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (config.NODE_ENV === 'production')
    throw new HTTPException(404, { message: 'Compute is not available for this project yet.' })
  if (write && !['owner', 'administrator'].includes(p.role))
    throw new HTTPException(403, { message: 'Your role cannot deploy Compute instances.' })
  if (write && p.status !== 'ACTIVE_HEALTHY')
    throw new HTTPException(409, { message: 'Resume the project before deploying Compute.' })
  return p
}
async function present(row: ComputeRow) {
  const states = await Promise.all(
    row.containers.map(async (container) => {
      try {
        const [state] = JSON.parse(await docker(['inspect', container.name]))
        return Boolean(state.State.Running)
      } catch {
        return false
      }
    })
  )
  const live = states.filter(Boolean).length

  return {
    type: 'project_compute_instance' as const,
    id: row.name,
    attributes: {
      spec: row.spec,
      build_state: row.state === 'deleting' ? 'active' : row.state,
      secret_generation: row.active_generation ?? '',
      state_reason: row.error ?? undefined,
      image_version: row.active_generation ?? undefined,
      deleting: row.state === 'deleting',
      instances: {
        declared: row.spec.instances,
        live,
        ready: live,
        stale: row.active_generation !== row.generation ? row.containers.length : 0,
      },
    },
  }
}
standaloneCompute.get(path, authenticate, async (c) => {
  const p = await access(c)
  const rows = await sql<
    ComputeRow[]
  >`select * from openstead.compute_instances where project_ref=${p.ref} order by name`
  return c.json({ data: await Promise.all(rows.map(present)) })
})
standaloneCompute.get(path + '/:name', authenticate, async (c) => {
  const p = await access(c),
    name = computeName.parse(c.req.param('name'))
  const [row] = await sql<
    ComputeRow[]
  >`select * from openstead.compute_instances where project_ref=${p.ref} and name=${name}`
  if (!row) throw new HTTPException(404, { message: 'Compute instance not found.' })
  return c.json({ data: await present(row) })
})
standaloneCompute.post(path + '/:name/uploads', authenticate, async (c) => {
  const p = await access(c, true),
    name = computeName.parse(c.req.param('name')),
    token = randomToken(),
    id = randomUUID(),
    expires = new Date(Date.now() + 15 * 60000)
  await sql`delete from openstead.compute_uploads where expires_at<now()`
  await sql`insert into openstead.compute_uploads(id,project_ref,user_id,name,token_hash,expires_at) values(${id},${p.ref},${c.get('account').id},${name},${tokenHash(token)},${expires})`
  return c.json(
    {
      data: {
        type: 'project_compute_instance_upload',
        id,
        attributes: {
          url: new URL('/v2/compute-uploads/' + token, c.req.url).href,
          method: 'PUT',
          expires_at: expires.toISOString(),
        },
      },
    },
    201
  )
})
const upload = z
  .object({
    files: z
      .array(
        z
          .object({
            name: edgeFile.refine(
              (name) =>
                !['secrets.json', '_openstead_env.mjs', '_openstead_boot.mjs'].includes(name)
            ),
            content: z.string().max(1000000),
          })
          .strict()
      )
      .min(1)
      .max(1000),
  })
  .strict()
  .refine(
    (value) => new Set(value.files.map((f) => f.name)).size === value.files.length,
    'File names must be unique.'
  )
standaloneCompute.put('/v2/compute-uploads/:token', async (c) => {
  if (config.NODE_ENV === 'production')
    throw new HTTPException(404, { message: 'Compute is not available yet.' })
  if (Number(c.req.header('content-length') ?? 0) > 6000000)
    throw new HTTPException(413, { message: 'Compute source exceeds the upload limit.' })
  const text = await c.req.text()
  if (Buffer.byteLength(text) > 6000000)
    throw new HTTPException(413, { message: 'Compute source exceeds the upload limit.' })
  const body = upload.parse(JSON.parse(text)),
    hash = tokenHash(z.string().min(40).max(100).parse(c.req.param('token')))
  const rows =
    await sql`update openstead.compute_uploads set source=${sql.json(body.files)} where token_hash=${hash} and ${runtimeProjectScope('project_ref')} and source is null and consumed_at is null and expires_at>now() returning id`
  if (!rows.length)
    throw new HTTPException(404, {
      message: 'Upload expired or was already used. Request another upload.',
    })
  return c.body(null, 204)
})
standaloneCompute.post(path + '/:name/deploy', authenticate, async (c) => {
  const p = await access(c, true),
    name = computeName.parse(c.req.param('name'))
  const body = z
    .object({
      data: z
        .object({
          type: z.literal('project_compute_instance'),
          attributes: z
            .object({ spec: computeSpec, context_upload_id: z.string().uuid() })
            .strict(),
        })
        .strict(),
    })
    .strict()
    .parse(await c.req.json())
  const spec = body.data.attributes.spec,
    generation = randomUUID()
  const row = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(714058)`
    const [upload] =
      await tx`select * from openstead.compute_uploads where id=${body.data.attributes.context_upload_id} and project_ref=${p.ref} and user_id=${c.get('account').id} and name=${name} and consumed_at is null and expires_at>now() for update`
    if (!upload?.source)
      throw new HTTPException(400, {
        message: 'Upload the source for this project and instance before deploying.',
      })
    const files = z.array(z.object({ name: edgeFile, content: z.string() })).parse(upload.source)
    const entrypoint =
      spec.runtime === 'deno' ? 'main.ts' : spec.runtime === 'node' ? 'index.js' : 'Dockerfile'
    if (!files.some((file) => file.name === entrypoint))
      throw new HTTPException(400, { message: 'The source is missing ' + entrypoint + '.' })
    if (spec.runtime === 'deno' && files.some((file) => file.name === 'index.ts'))
      throw new HTTPException(400, { message: 'Use main.ts for the Deno Compute entrypoint.' })
    const [current] = await tx<
      ComputeRow[]
    >`select * from openstead.compute_instances where project_ref=${p.ref} and name=${name}`
    if (current && ['building', 'deleting'].includes(current.state))
      throw new HTTPException(409, { message: 'Wait for the current Compute operation to finish.' })
    const [{ memory }] = await tx<
      { memory: number }[]
    >`select coalesce(sum((case when active_spec is null then 0 else (case when active_spec->>'size'='4gb-2vcpu' then 4 else 2 end)*(active_spec->>'instances')::int end)+(case when state='building' then (case when spec->>'size'='4gb-2vcpu' then 4 else 2 end)*(spec->>'instances')::int else 0 end)),0)::int as memory from openstead.compute_instances where not(project_ref=${p.ref} and name=${name})`
    const currentMemory = current?.active_spec
      ? (current.active_spec.size.startsWith('4') ? 4 : 2) * current.active_spec.instances
      : 0
    if (memory + currentMemory + (spec.size.startsWith('4') ? 4 : 2) * spec.instances > 8)
      throw new HTTPException(409, {
        message:
          'The local Compute capacity is exhausted. Remove unused instances or reduce the deployment size.',
      })
    const [result] = await tx<
      ComputeRow[]
    >`insert into openstead.compute_instances(id,project_ref,name,spec,source,state,generation) values(${randomUUID()},${p.ref},${name},${tx.json(spec)},${tx.json(files)},'building',${generation}) on conflict(project_ref,name) do update set spec=excluded.spec,source=excluded.source,state='building',generation=excluded.generation,error=null,updated_at=now() returning *`
    await tx`update openstead.compute_uploads set consumed_at=now() where id=${upload.id}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.compute_deployed',${tx.json({ project_ref: p.ref, name })})`
    return result
  })
  return c.json({ data: await present(row) }, 202)
})
standaloneCompute.delete(path + '/:name', authenticate, async (c) => {
  const p = await access(c, true),
    name = computeName.parse(c.req.param('name'))
  const rows =
    await sql`update openstead.compute_instances set state='deleting',updated_at=now() where project_ref=${p.ref} and name=${name} and state<>'building' returning id`
  if (!rows.length)
    throw new HTTPException(409, { message: 'The instance does not exist or is still deploying.' })
  return c.body(null, 202)
})
standaloneCompute.get(path + '/:name/logs', authenticate, async (c) => {
  const p = await access(c),
    name = computeName.parse(c.req.param('name'))
  const q = z
    .object({
      stream: z.enum(['requests', 'output', 'builds']),
      start: z.string().datetime(),
      end: z.string().datetime(),
      message: z.string().max(1000).default(''),
    })
    .parse(c.req.query())
  return c.json({
    result: readComputeLogs(p.ref, name, q.stream, q.start, q.end, q.message),
    error: null,
  })
})
export const standaloneComputeGateway = new Hono()
standaloneComputeGateway.all('/project/:ref/compute/v1/:name{.+}', async (c) => {
  const ref = z
      .string()
      .regex(/^[a-f0-9]{20}$/)
      .parse(c.req.param('ref')),
    name = computeName.parse(c.req.param('name').split('/')[0])
  const [row] = await sql<
    ComputeRow[]
  >`select i.* from openstead.compute_instances i join openstead.projects p on p.ref=i.project_ref where i.project_ref=${ref} and i.name=${name} and p.status='ACTIVE_HEALTHY' and i.active_generation is not null`
  if (!row || row.active_spec?.exposure !== 'public')
    throw new HTTPException(404, { message: 'Compute endpoint not found.' })
  const target = row.containers[Math.floor(Math.random() * row.containers.length)]
  if (!target?.port) throw new HTTPException(503, { message: 'Compute is not ready.' })
  const headers = new Headers(c.req.raw.headers)
  for (const key of [...headers.keys()])
    if (
      ['host', 'cookie', 'connection', 'forwarded', 'upgrade', 'transfer-encoding'].includes(key) ||
      key.startsWith('x-forwarded-') ||
      key.startsWith('x-openstead-')
    )
      headers.delete(key)
  const incoming = new URL(c.req.url),
    rest = incoming.pathname.slice(`/project/${ref}/compute/v1/${name}`.length) || '/'
  const started = performance.now()
  try {
    const r = await fetch(`http://127.0.0.1:${target.port}${rest}${incoming.search}`, {
      method: c.req.method,
      headers,
      body: ['GET', 'HEAD'].includes(c.req.method) ? undefined : c.req.raw.body,
      duplex: 'half',
      redirect: 'manual',
      signal: AbortSignal.timeout(60000),
    } as RequestInit & { duplex: 'half' })
    computeLog(
      ref,
      name,
      'requests',
      JSON.stringify({
        method: c.req.method,
        path: rest,
        status: r.status,
        duration_ms: performance.now() - started,
      })
    )
    const output = new Headers(r.headers)
    for (const key of [
      'connection',
      'transfer-encoding',
      'set-cookie',
      'content-length',
      'content-encoding',
    ])
      output.delete(key)
    return new Response(r.body, { status: r.status, headers: output })
  } catch {
    computeLog(ref, name, 'requests', 'Compute request failed.', 'ERROR')
    throw new HTTPException(502, { message: 'Compute could not complete this request.' })
  }
})
