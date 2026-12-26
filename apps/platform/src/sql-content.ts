import { notebookInput, prepareNotebook } from './explorer-notebook.ts'
import { randomUUID } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
const uuid = z.string().uuid()
const title = z.string().trim().min(1).max(256)
const ids = z
  .string()
  .transform((v) => v.split(','))
  .pipe(z.array(uuid).min(1).max(100))
export const sqlContent = new Hono<Env>()
sqlContent.use('*', authenticate)
async function access(c: Context<Env>) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!)
  if (c.req.query('type') && !['sql', 'report', 'notebook', 'log_sql'].includes(c.req.query('type')!))
    throw new HTTPException(400, {
      message: 'This content type is not supported.',
    })
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  const [profile] =
    await sql`insert into openstead.profiles(user_id,username) values(${c.get('account').id},${c.get('account').email.split('@')[0]}) on conflict(user_id) do update set user_id=excluded.user_id returning id,username`
  return { p, owner: Number(profile.id), username: profile.username }
}
async function ownedFolder(ref: string, owner: number, id: string) {
  const [row] =
    await sql`select * from openstead.sql_folders where id=${id} and project_ref=${ref} and owner_id=${owner}`
  if (!row) throw new HTTPException(404, { message: 'Folder not found.' })
  return row
}
async function contentRows(ref: string, owner: number) {
  return sql`select c.*,p.id as project_id,c.type as type,jsonb_build_object('id',c.owner_id::int,'username',u.username) as owner,jsonb_build_object('id',v.id::int,'username',v.username) as updated_by from openstead.sql_content c join openstead.projects p on p.ref=c.project_ref join openstead.profiles u on u.id=c.owner_id left join openstead.profiles v on v.id=c.last_updated_by where c.project_ref=${ref} and (c.owner_id=${owner} or c.visibility='project')`
}
function wire(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...row,
    project_id: Number(row.project_id),
    owner_id: Number(row.owner_id),
    last_updated_by: row.last_updated_by == null ? null : Number(row.last_updated_by),
  }
}
function page(rows: Record<string, unknown>[], c: Context<Env>) {
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(100)
    .parse(c.req.query('limit') ?? '100')
  const offset = z.coerce
    .number()
    .int()
    .min(0)
    .max(100000)
    .parse(c.req.query('cursor') ?? '0')
  const name = (c.req.query('name') ?? '').toLowerCase()
  const sort = z.enum(['name', 'inserted_at']).parse(c.req.query('sort_by') ?? 'inserted_at')
  const asc = c.req.query('sort_order') === 'asc' || sort === 'name'
  const filtered = rows
    .filter((r) => String(r.name).toLowerCase().includes(name))
    .sort(
      (a, b) =>
        (a[sort] instanceof Date ? a[sort].toISOString() : String(a[sort])).localeCompare(
          b[sort] instanceof Date ? b[sort].toISOString() : String(b[sort])
        ) * (asc ? 1 : -1) || String(a.id).localeCompare(String(b.id))
    )
  return {
    data: filtered.slice(offset, offset + limit).map(wire),
    cursor: offset + limit < filtered.length ? String(offset + limit) : undefined,
  }
}
sqlContent.get('/:ref/content/count', async (c) => {
  const { p, owner } = await access(c)
  const rows = await contentRows(p.ref, owner)
  const filtered = rows.filter(
    (r) =>
      (!c.req.query('type') || r.type === c.req.query('type')) &&
      String(r.name)
        .toLowerCase()
        .includes((c.req.query('name') ?? '').toLowerCase())
  )
  return c.json({
    private: filtered.filter((r) => r.visibility === 'user').length,
    shared: filtered.filter((r) => r.visibility === 'project').length,
    favorites: filtered.filter((r) => r.favorite).length,
  })
})
sqlContent.get('/:ref/content/item/:id', async (c) => {
  const { p, owner } = await access(c)
  const id = uuid.parse(c.req.param('id'))
  const row = (await contentRows(p.ref, owner)).find((r) => r.id === id)
  if (!row) throw new HTTPException(404, { message: 'Query not found.' })
  return c.json(wire(row))
})
sqlContent.get('/:ref/content/folders', async (c) => {
  const { p, owner } = await access(c)
  const folders =
    await sql`select f.*,p.id as project_id from openstead.sql_folders f join openstead.projects p on p.ref=f.project_ref where f.project_ref=${p.ref} and f.owner_id=${owner} and f.parent_id is null order by f.name,f.id`
  const contents = page(
    (await contentRows(p.ref, owner)).filter((r) => r.owner_id == owner && r.folder_id === null),
    c
  )
  return c.json({
    data: {
      folders: folders.map(wire),
      contents: contents.data.map(({ content, ...metadata }) => metadata),
    },
    cursor: contents.cursor,
  })
})
sqlContent.post('/:ref/content/folders', async (c) => {
  const { p, owner } = await access(c)
  const b = z
    .object({ name: title, parentId: uuid.optional(), parent_id: uuid.optional() })
    .strict()
    .parse(await c.req.json())
  const parent = b.parentId ?? b.parent_id ?? null
  if (parent) await ownedFolder(p.ref, owner, parent)
  const [row] =
    await sql`insert into openstead.sql_folders(id,project_ref,owner_id,name,parent_id) values(${randomUUID()},${p.ref},${owner},${b.name},${parent}) returning *`
  return c.json(wire({ ...row, project_id: p.id }), 201)
})
sqlContent.get('/:ref/content/folders/:id', async (c) => {
  const { p, owner } = await access(c),
    id = uuid.parse(c.req.param('id'))
  await ownedFolder(p.ref, owner, id)
  const folders =
    await sql`select f.*,p.id as project_id from openstead.sql_folders f join openstead.projects p on p.ref=f.project_ref where f.project_ref=${p.ref} and f.owner_id=${owner} and f.parent_id=${id} order by f.name,f.id`
  const contents = page(
    (await contentRows(p.ref, owner)).filter((r) => r.owner_id == owner && r.folder_id === id),
    c
  )
  return c.json({
    data: {
      folders: folders.map(wire),
      contents: contents.data.map(({ content, ...metadata }) => metadata),
    },
    cursor: contents.cursor,
  })
})
sqlContent.patch('/:ref/content/folders/:id', async (c) => {
  const { p, owner } = await access(c),
    id = uuid.parse(c.req.param('id'))
  await ownedFolder(p.ref, owner, id)
  const b = z
    .object({ name: title, parentId: uuid.optional() })
    .strict()
    .parse(await c.req.json())
  if (b.parentId) {
    let parent: string | null = b.parentId
    for (let n = 0; parent; n++) {
      if (parent === id || n > 100)
        throw new HTTPException(400, { message: 'A folder cannot contain itself.' })
      parent = (await ownedFolder(p.ref, owner, parent)).parent_id
    }
  }
  const [row] =
    await sql`update openstead.sql_folders set name=${b.name},parent_id=coalesce(${b.parentId ?? null},parent_id) where id=${id} and owner_id=${owner} and project_ref=${p.ref} returning *`
  return c.json(wire({ ...row, project_id: p.id }))
})
sqlContent.delete('/:ref/content/folders', async (c) => {
  const { p, owner } = await access(c)
  const selected = ids.parse(c.req.query('ids'))
  for (const id of selected) await ownedFolder(p.ref, owner, id)
  const rows =
    await sql`delete from openstead.sql_folders where id in ${sql(selected)} and project_ref=${p.ref} and owner_id=${owner} returning id`
  return c.json(rows)
})
sqlContent.get('/:ref/content', async (c) => {
  const { p, owner } = await access(c)
  if (c.req.query('key') === 'sql-history') {
    const rows =
      await sql`select id,query,status,duration_ms,inserted_at from openstead.sql_history where project_ref=${p.ref} and user_id=${c.get('account').id} order by inserted_at desc limit 100`
    return c.json({ data: rows })
  }
  const rows = (await contentRows(p.ref, owner)).filter(
    (r) =>
      (!c.req.query('type') || r.type === c.req.query('type')) &&
      (!c.req.query('visibility') || r.visibility === c.req.query('visibility')) &&
      (c.req.query('favorite') !== 'true' || r.favorite)
  )
  return c.json(page(rows, c))
})
sqlContent.put('/:ref/content', async (c) => {
  const { p, owner } = await access(c)
  const b = z
    .object({
      id: uuid.default(randomUUID),
      name: title,
      description: z.string().max(2000).default(''),
      type: z.enum(['sql', 'report', 'notebook', 'log_sql']),
      visibility: z.enum(['user', 'project']),
      content: z.union([
        notebookInput,
        z.object({
          sql: z.string().max(980000),
          content_id: z.string(),
          schema_version: z.string(),
          chart: z.record(z.unknown()).optional(),
        }),
        z
          .object({
            schema_version: z.literal(1),
            period_start: z.record(z.string()),
            period_end: z.record(z.string()),
            rows: z.array(z.unknown()).optional(),
          })
          .passthrough(),
      ]),
      folder_id: uuid.nullable().optional(),
      favorite: z.boolean().optional(),
      owner_id: z.number().optional(),
      project_id: z.number().optional(),
    })
    .parse(await c.req.json())
  if ((b.type === 'sql' || b.type === 'log_sql') && !('sql' in b.content))
    throw new HTTPException(400, { message: 'SQL content is required.' })
  if (b.type === 'report' && b.content.schema_version !== 1)
    throw new HTTPException(400, { message: 'Use report schema version 1.' })
  if (b.visibility === 'project' && !['owner', 'administrator', 'developer'].includes(p.role))
    throw new HTTPException(403, { message: 'Your role cannot share project queries.' })
  if (b.folder_id) await ownedFolder(p.ref, owner, b.folder_id)
  const result = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${b.id},0))`
    const [existing] =
      await tx`select owner_id,project_ref,content from openstead.sql_content where id=${b.id}`
    if (existing && (existing.owner_id != owner || existing.project_ref !== p.ref))
      throw new HTTPException(404, { message: 'Query not found.' })
    let content = b.content
    if (b.type === 'notebook') {
      try {
        content = prepareNotebook(b.content, existing?.content)
      } catch {
        throw new HTTPException(400, {
          message: 'Notebook cell identities or content are invalid.',
        })
      }
    }
    const [row] =
      await tx`insert into openstead.sql_content(id,project_ref,owner_id,name,description,visibility,content,folder_id,favorite,last_updated_by,type) values(${b.id},${p.ref},${owner},${b.name},${b.description},${b.visibility},${tx.json(content)},${b.folder_id ?? null},${b.favorite ?? false},${owner},${b.type}) on conflict(id) do update set type=excluded.type,name=excluded.name,description=excluded.description,visibility=excluded.visibility,content=excluded.content,folder_id=excluded.folder_id,favorite=coalesce(${b.favorite ?? null},openstead.sql_content.favorite),updated_at=now(),last_updated_by=${owner} returning *`
    return row
  })
  return c.json(wire({ ...result, type: b.type, project_id: p.id }))
})
sqlContent.delete('/:ref/content', async (c) => {
  const { p, owner } = await access(c),
    selected = ids.parse(c.req.query('ids'))
  const rows =
    await sql`delete from openstead.sql_content where project_ref=${p.ref} and owner_id=${owner} and id in ${sql(selected)} returning id`
  return c.json(rows)
})
sqlContent.get('/:ref/sql/history', async (c) => {
  const { p } = await access(c)
  const rows =
    await sql`select id,query,status,duration_ms,inserted_at from openstead.sql_history where project_ref=${p.ref} and user_id=${c.get('account').id} order by inserted_at desc limit 100`
  return c.json(rows)
})
