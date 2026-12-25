import { Hono } from 'hono'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
export const notifications = new Hono<Env>()
notifications.get('/platform/notifications', authenticate, async (c) => {
  const q = z
    .object({
      offset: z.coerce.number().int().min(0).max(100000).default(0),
      limit: z.coerce.number().int().min(1).max(100).default(10),
      status: z.string().default('new,seen'),
      priority: z.string().optional(),
      org_slug: z.string().optional(),
      project_ref: z.string().optional(),
    })
    .parse(c.req.query())
  const statuses = z.array(z.enum(['new', 'seen', 'archived'])).parse(q.status.split(','))
  const priorities = q.priority
    ? z.array(z.enum(['Critical', 'Warning', 'Info'])).parse(q.priority.split(','))
    : null
  const rows =
    await sql`select n.id,n.inserted_at,n.status,n.priority,n.name,n.data,n.meta from openstead.notifications n left join openstead.organizations o on o.id=n.organization_id where n.user_id=${c.get('account').id} and n.status=any(${statuses}) and (${priorities}::text[] is null or n.priority=any(${priorities}::text[])) and (${q.org_slug ?? null}::text is null or o.slug=any(${q.org_slug?.split(',') ?? null}::text[])) and (${q.project_ref ?? null}::text is null or n.project_ref=any(${q.project_ref?.split(',') ?? null}::text[])) and (n.organization_id is null or exists(select 1 from openstead.memberships m where m.organization_id=n.organization_id and m.user_id=n.user_id)) order by n.inserted_at desc,n.id limit ${q.limit} offset ${q.offset}`
  return c.json(rows)
})
notifications.patch('/platform/notifications', authenticate, async (c) => {
  const changes = z
    .array(z.object({ id: z.string().uuid(), status: z.enum(['new', 'seen', 'archived']) }))
    .min(1)
    .max(100)
    .parse(await c.req.json())
  return c.json(
    await sql.begin(async (tx) => {
      const updated = []
      for (const change of changes)
        updated.push(
          ...(await tx`update openstead.notifications set status=${change.status} where id=${change.id} and user_id=${c.get('account').id} returning id,inserted_at,status,priority,name,data,meta`)
        )
      return updated
    })
  )
})
export async function notifyOrganization(
  id: number,
  key: string,
  priority: 'Critical' | 'Warning' | 'Info',
  title: string,
  message: string,
  ref?: string
) {
  await sql`insert into openstead.notifications(user_id,organization_id,project_ref,priority,name,data,dedup_key) select m.user_id,o.id,${ref ?? null},${priority},${title},jsonb_build_object('title',${title}::text,'message',${message}::text,'org_slug',o.slug,'project_ref',${ref ?? null}::text,'actions',jsonb_build_array(jsonb_build_object('label','View usage','url','/org/'||o.slug||'/usage'))),${key} from openstead.organizations o join openstead.memberships m on m.organization_id=o.id where o.id=${id} and m.role in ('owner','administrator') on conflict(user_id,dedup_key) do nothing`
}
