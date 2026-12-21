import type { platformComponents } from 'api-types'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, membership, type Env } from './security.ts'

export const AUDIT_RETENTION_DAYS = 30
const MAX_AUDIT_ROWS = 10000
export const auditRange = z
  .object({
    iso_timestamp_start: z.string().datetime({ offset: true }),
    iso_timestamp_end: z.string().datetime({ offset: true }),
  })
  .superRefine((value, ctx) => {
    const start = Date.parse(value.iso_timestamp_start),
      end = Date.parse(value.iso_timestamp_end)
    if (start > end)
      ctx.addIssue({
        code: 'custom',
        message: 'Choose a start date before the end date.',
        path: ['iso_timestamp_start'],
      })
    if (end - start > 31 * 86400000)
      ctx.addIssue({
        code: 'custom',
        message: 'Date range exceeded. Select up to 31 days.',
        path: ['iso_timestamp_end'],
      })
  })

type EventRow = {
  id: string
  action: string
  created_at: Date
  organization_slug: string | null
  source: string
  user_id: string | null
  email: string | null
  method: string
  route: string
  status: number
}
export async function readAuditEvents(
  user: { id: string; email: string },
  query: z.infer<typeof auditRange>,
  organizationId?: number
) {
  const start = new Date(query.iso_timestamp_start),
    end = new Date(query.iso_timestamp_end)
  const rows =
    organizationId === undefined
      ? await sql<EventRow[]>`
      select * from (
        select 'platform-'||e.id as id,e.action,e.created_at,o.slug as organization_slug,'platform' as source,e.user_id,u.email,e.method,e.route,e.status
        from openstead.audit_events e left join openstead.organizations o on o.id=e.organization_id left join auth.users u on u.id=e.user_id where e.user_id=${user.id}
        union all
        select 'auth-'||a.id,a.payload->>'action',a.created_at,null,'auth',${user.id}::uuid,${user.email},'','',200
        from auth.audit_log_entries a where a.payload->>'actor_id'=${user.id}
      ) events where created_at>=greatest(${start},now()-interval '30 days') and created_at<=${end}
      order by created_at desc,id desc limit ${MAX_AUDIT_ROWS + 1}`
      : await sql<EventRow[]>`
      select 'platform-'||e.id as id,e.action,e.created_at,o.slug as organization_slug,'platform' as source,e.user_id,u.email,e.method,e.route,e.status
      from openstead.audit_events e join openstead.organizations o on o.id=e.organization_id left join auth.users u on u.id=e.user_id
      where e.organization_id=${organizationId} and e.created_at>=greatest(${start},now()-interval '30 days') and e.created_at<=${end}
      order by e.created_at desc,e.id desc limit ${MAX_AUDIT_ROWS + 1}`
  if (rows.length > MAX_AUDIT_ROWS)
    throw new HTTPException(400, {
      message:
        'Audit result exceeds 10,000 events. Select a smaller date range to view and export all matching events.',
    })
  return {
    result: rows.map((event) => ({
      timestamp: event.created_at.getTime() * 1000,
      request_id: event.id,
      organization_slug: event.organization_slug,
      action: {
        name: event.action,
        method: event.method,
        route: event.route,
        status: event.status,
      },
      actor: { token_type: event.source, user_id: event.user_id, email: event.email },
    })),
    retention_period: AUDIT_RETENTION_DAYS,
  } satisfies platformComponents['schemas']['AuditLogsResponse_Output']
}

export const organizationAudit = new Hono<Env>()
organizationAudit.get('/:slug/audit', authenticate, async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'), ['owner'])
  return c.json(await readAuditEvents(c.get('account'), auditRange.parse(c.req.query()), org.id))
})

export async function purgeExpiredAuditEvents() {
  await sql`delete from openstead.audit_events where created_at<now()-interval '30 days'`
  await sql`delete from auth.audit_log_entries where created_at<now()-interval '30 days'`
}
