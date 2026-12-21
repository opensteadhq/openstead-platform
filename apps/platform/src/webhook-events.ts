import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sql } from './database.ts'
import { openWebhookSecrets, sendPlatformWebhook } from './webhook-delivery.ts'
export const webhookEventTypes = [
  'v1.project.paused',
  'v1.project.created',
  'v1.project.restored',
  'v1.project.transferred',
  'v1.project.removed',
  'v1.project.restarted',
  'v1.project.status.changed',
  'v1.project.backup.started',
  'v1.project.branch.created',
  'v1.project.branch.updated',
  'v1.project.branch.removed',
  'v1.organization.member.invitation.created',
  'v1.organization.member.invitation.canceled',
  'v1.organization.member.added',
  'v1.organization.member.removed',
  'v1.organization.member.role.assigned',
  'v1.organization.member.role.removed',
  'v1.organization.member.role.updated',
  'v1.organization.billing.plan.upgraded',
  'v1.organization.billing.plan.downgraded',
] as const
export const webhookEventTypeSchema = z.enum(webhookEventTypes)
export type WebhookEventRow = {
  id: string
  type: z.infer<typeof webhookEventTypeSchema>
  payload: Record<string, unknown>
  created_at: Date
}
// Only trusted control-plane jobs publish project events. There is no public event injection endpoint.
export async function publishProjectWebhook(
  ref: string,
  type: z.infer<typeof webhookEventTypeSchema>,
  payload: Record<string, unknown>,
  sourceKey: string
) {
  if (!type.startsWith('v1.project.')) throw Error('A project lifecycle event is required.')
  const [project] =
    await sql`select p.organization_id,o.slug from openstead.projects p join openstead.organizations o on o.id=p.organization_id where p.ref=${ref}`
  if (!project) throw Error('Project is not registered.')
  const [event] =
    await sql`insert into openstead.webhook_events(id,source_key,organization_id,project_ref,type,payload)
 values(${randomUUID()},${sourceKey},${project.organization_id},${ref},${type},${sql.json({ ...payload, organization_slug: project.slug, project_ref: ref })}) on conflict(source_key) do nothing returning id`
  return event?.id
}
export async function runPlatformWebhooks() {
  await sql`delete from openstead.webhook_events where created_at<now()-interval '30 days'`
  await sql`delete from openstead.webhook_manual_actions where created_at<now()-interval '1 minute'`
  await sql`insert into openstead.webhook_deliveries(id,endpoint_id,event_id)
 select gen_random_uuid(),p.id,e.id from openstead.webhook_events e join openstead.webhook_endpoints p on p.organization_id=e.organization_id
 where p.enabled and coalesce(e.source_key,'') not like 'test:%' and e.created_at>=p.created_at and (p.project_ref is null or p.project_ref=e.project_ref)
 and (p.event_types @> ARRAY['*']::text[] or e.type=any(p.event_types))
 and not exists(select 1 from openstead.webhook_deliveries d where d.endpoint_id=p.id and d.event_id=e.id) on conflict do nothing`
  const pending = await sql<
    { id: string }[]
  >`select id from openstead.webhook_deliveries where status in ('pending','failure') and attempts<10 and next_attempt_at<=now() order by next_attempt_at limit 50`
  for (const { id } of pending)
    await sql.begin(async (tx) => {
      const [row] = await tx<
        {
          id: string
          endpoint_id: string
          event_id: string
          enabled: boolean
          url: string
          secrets_encrypted: string
          type: WebhookEventRow['type']
          payload: Record<string, unknown>
          created_at: Date
          attempts: number
        }[]
      >`
    select d.id,d.endpoint_id,d.event_id,d.attempts,p.enabled,p.url,p.secrets_encrypted,e.type,e.payload,e.created_at from openstead.webhook_deliveries d join openstead.webhook_endpoints p on p.id=d.endpoint_id join openstead.webhook_events e on e.id=d.event_id where d.id=${id} and d.status in ('pending','failure') and d.attempts<10 and d.next_attempt_at<=now() for update of p,d skip locked`
      if (!row) return
      if (!row.enabled) {
        await tx`update openstead.webhook_deliveries set status='skipped',error_message='Endpoint is disabled.' where id=${id}`
        return
      }
      let response = {
        code: 0,
        headers: {} as Record<string, string>,
        body: 'Destination validation or delivery failed.',
      }
      try {
        response = await sendPlatformWebhook(row.url, openWebhookSecrets(row.secrets_encrypted), {
          id: row.event_id,
          type: row.type,
          timestamp: row.created_at.toISOString(),
          payload: row.payload,
        })
      } catch {
        response = { code: 0, headers: {}, body: 'Destination validation or delivery failed.' }
      }
      const success = response.code >= 200 && response.code < 300
      await tx`update openstead.webhook_deliveries set status=${success ? 'success' : 'failure'},response_code=${response.code},response_headers=${tx.json(response.headers)},response_body=${response.body},error_message=${success ? null : 'Destination did not accept the event.'},attempts=attempts+1,attempt_timestamp=now(),next_attempt_at=now()+least(3600,5*power(2,least(attempts,10)))*interval '1 second' where id=${id}`
    })
}
