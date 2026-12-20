import type { platformComponents } from 'api-types'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'

export const accountAudit = new Hono<Env>()
accountAudit.get('/profile/audit', authenticate, async (c) => {
  const query = z
    .object({
      iso_timestamp_start: z.string().datetime({ offset: true }),
      iso_timestamp_end: z.string().datetime({ offset: true }),
    })
    .parse(c.req.query())
  const start = new Date(query.iso_timestamp_start)
  const end = new Date(query.iso_timestamp_end)
  if (start > end)
    throw new HTTPException(400, { message: 'Choose a start date before the end date.' })
  const user = c.get('account')
  const rows = await sql<
    {
      id: string
      action: string
      created_at: Date
      organization_slug: string | null
      source: string
    }[]
  >`
    select * from (
      select 'platform-' || e.id as id,e.action,e.created_at,o.slug as organization_slug,'platform' as source
      from openstead.audit_events e left join openstead.organizations o on o.id=e.organization_id
      where e.user_id=${user.id}
      union all
      select 'auth-' || a.id,a.payload->>'action',a.created_at,null,'auth'
      from auth.audit_log_entries a where a.payload->>'actor_id'=${user.id}
    ) events where created_at>=greatest(${start},now()-interval '30 days') and created_at<=${end}
    order by created_at desc,id desc limit 1000`
  return c.json({
    result: rows.map((event) => ({
      timestamp: event.created_at.getTime() * 1000,
      request_id: event.id,
      organization_slug: event.organization_slug,
      action: { name: event.action, method: '', route: '', status: 200 },
      actor: { token_type: event.source, user_id: user.id, email: user.email },
    })),
    retention_period: 30,
  } satisfies platformComponents['schemas']['UserAuditLogsResponse_Output'])
})
