import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, membership, type Env } from './security.ts'
import {
  deliverAuditBatch,
  drainConfigSchema,
  MASKED_HEADER,
  maskedDrainConfig,
  openDrainConfig,
  resolveDrainTarget,
  sealDrainConfig,
} from './audit-drain-delivery.ts'

const payloadSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: z.string().trim().max(500).default(''),
    type: z.literal('webhook'),
    config: drainConfigSchema,
  })
  .strict()
type DrainRow = {
  id: number
  organization_id: number
  token: string
  name: string
  description: string
  config_encrypted: string
  created_at: Date
}
const serialize = (d: DrainRow, slug: string) => ({
  id: d.id,
  token: d.token,
  name: d.name,
  description: d.description,
  type: 'webhook' as const,
  config: maskedDrainConfig(openDrainConfig(d.config_encrypted)),
  metadata: { organization_slug: slug, type: 'audit-log-drain' as const },
})
export const auditDrains = new Hono<Env>()
auditDrains.use('*', authenticate)
const base = '/:slug/analytics/audit-log-drains'
auditDrains.get(base, async (c) => {
  const org = await membership(c.get('account').id, z.string().min(1).parse(c.req.param('slug')), [
    'owner',
  ])
  const rows = await sql<
    DrainRow[]
  >`select * from openstead.audit_drains where organization_id=${org.id} order by id desc`
  return c.json(rows.map((d) => serialize(d, org.slug)))
})
for (const method of ['post', 'put'] as const) {
  auditDrains[method](method === 'post' ? base : base + '/:token', async (c) => {
    const actor = c.get('account'),
      org = await membership(actor.id, z.string().min(1).parse(c.req.param('slug')), ['owner'])
    const payload = payloadSchema.parse(await c.req.json())
    await resolveDrainTarget(payload.config.url)
    const saved = await sql.begin(async (tx) => {
      await tx`select id from openstead.organizations where id=${org.id} for update`
      const [owner] =
        await tx`select 1 from openstead.memberships where organization_id=${org.id} and user_id=${actor.id} and role='owner'`
      if (!owner)
        throw new HTTPException(403, { message: 'Only an owner can manage audit log drains.' })
      const token = z.string().uuid().optional().parse(c.req.param('token'))
      const [current] = token
        ? await tx<
            DrainRow[]
          >`select * from openstead.audit_drains where organization_id=${org.id} and token=${token} for update`
        : []
      if (token && !current) throw new HTTPException(404, { message: 'Audit log drain not found.' })
      const [{ count }] = await tx<
        { count: number }[]
      >`select count(*)::int as count from openstead.audit_drains where organization_id=${org.id}`
      if (!current && count >= 5)
        throw new HTTPException(400, {
          message: 'Each organization supports up to five audit destinations.',
        })
      const [duplicate] =
        await tx`select id from openstead.audit_drains where organization_id=${org.id} and name=${payload.name} and token<>${current?.token ?? randomUUID()}`
      if (duplicate)
        throw new HTTPException(400, { message: 'Audit destination name already exists.' })
      const oldHeaders = current ? openDrainConfig(current.config_encrypted).headers : {}
      for (const [k, v] of Object.entries(payload.config.headers))
        if (v === MASKED_HEADER) {
          const original = Object.entries(oldHeaders).find(
            ([name]) => name.toLowerCase() === k.toLowerCase()
          )
          if (!original)
            throw new HTTPException(400, { message: 'Enter a value for each new header.' })
          payload.config.headers[k] = original[1]
        }
      const encrypted = sealDrainConfig(payload.config)
      const [drain] = current
        ? await tx<
            DrainRow[]
          >`update openstead.audit_drains set name=${payload.name},description=${payload.description},config_encrypted=${encrypted} where id=${current.id} returning *`
        : await tx<
            DrainRow[]
          >`insert into openstead.audit_drains(organization_id,token,name,description,config_encrypted) values(${org.id},${randomUUID()},${payload.name},${payload.description},${encrypted}) returning *`
      await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${actor.id},${org.id},${current ? 'audit_drain.updated' : 'audit_drain.created'})`
      return drain
    })
    return c.json(serialize(saved, org.slug), method === 'post' ? 201 : 200)
  })
}
auditDrains.delete(base + '/:token', async (c) => {
  const actor = c.get('account'),
    org = await membership(actor.id, z.string().min(1).parse(c.req.param('slug')), ['owner'])
  await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [owner] =
      await tx`select 1 from openstead.memberships where organization_id=${org.id} and user_id=${actor.id} and role='owner'`
    if (!owner)
      throw new HTTPException(403, { message: 'Only an owner can remove audit destinations.' })
    const removed =
      await tx`delete from openstead.audit_drains where organization_id=${org.id} and token=${z.string().uuid().parse(c.req.param('token'))} returning id`
    if (!removed.length) throw new HTTPException(404, { message: 'Audit log drain not found.' })
    await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${actor.id},${org.id},'audit_drain.deleted')`
  })
  return c.json({})
})
auditDrains.post(base + '/:token/test', async (c) => {
  const org = await membership(c.get('account').id, z.string().min(1).parse(c.req.param('slug')), [
    'owner',
  ])
  await sql.begin(async (tx) => {
    const [d] = await tx<
      DrainRow[]
    >`select * from openstead.audit_drains where organization_id=${org.id} and token=${z.string().uuid().parse(c.req.param('token'))} for update`
    if (!d) throw new HTTPException(404, { message: 'Audit log drain not found.' })
    try {
      await deliverAuditBatch(
        openDrainConfig(d.config_encrypted),
        [
          {
            timestamp: Date.now() * 1000,
            request_id: randomUUID(),
            organization_slug: org.slug,
            action: { name: 'audit_drain.test', method: 'POST', route: '', status: 200 },
            actor: {
              token_type: 'platform',
              user_id: c.get('account').id,
              email: c.get('account').email,
            },
          },
        ],
        randomUUID()
      )
    } catch {
      throw new HTTPException(502, {
        message:
          'Destination did not accept the test. Check its URL, protocol, authentication and receiver logs.',
      })
    }
  })
  return c.json({ 'connected?': true })
})

export async function runAuditDrainDelivery() {
  const drains = await sql<{ id: number }[]>`select id from openstead.audit_drains order by id`
  for (const { id } of drains)
    await sql.begin(async (tx) => {
      const [drain] = await tx<
        (DrainRow & { slug: string })[]
      >`select d.*,o.slug from openstead.audit_drains d join openstead.organizations o on o.id=d.organization_id where d.id=${id} for update of d skip locked`
      if (!drain) return
      await tx`insert into openstead.audit_drain_deliveries(drain_id,event_id)
      select ${id},e.id from openstead.audit_events e where e.organization_id=${drain.organization_id} and e.created_at>=${drain.created_at} and e.created_at>=now()-interval '30 days'
      and not exists(select 1 from openstead.audit_drain_deliveries q where q.drain_id=${id} and q.event_id=e.id)
      on conflict do nothing`
      const rows = await tx<
        {
          event_id: string
          attempts: number
          created_at: Date
          action: string
          user_id: string | null
          email: string | null
          method: string
          route: string
          status: number
        }[]
      >`
      select q.event_id,q.attempts,e.created_at,e.action,e.user_id,u.email,e.method,e.route,e.status
      from openstead.audit_drain_deliveries q join openstead.audit_events e on e.id=q.event_id left join auth.users u on u.id=e.user_id
      where q.drain_id=${id} and q.delivered_at is null and q.next_attempt_at<=now() order by e.created_at,e.id limit 50`
      if (!rows.length) return
      const events = rows.map((e) => ({
        timestamp: e.created_at.getTime() * 1000,
        request_id: 'platform-' + e.event_id,
        organization_slug: drain.slug,
        action: { name: e.action, method: e.method, route: e.route, status: e.status },
        actor: { token_type: 'platform', user_id: e.user_id, email: e.email },
      }))
      try {
        await deliverAuditBatch(
          openDrainConfig(drain.config_encrypted),
          events,
          `drain-${id}-events-${rows.map((r) => r.event_id).join('-')}`
        )
        await tx`update openstead.audit_drain_deliveries set delivered_at=now(),attempts=attempts+1,last_error=null where drain_id=${id} and event_id in ${tx(rows.map((r) => r.event_id))}`
      } catch {
        await tx`update openstead.audit_drain_deliveries set attempts=attempts+1,last_error='Destination did not accept delivery',next_attempt_at=now()+least(3600,5*power(2,least(attempts,10))) * interval '1 second' where drain_id=${id} and event_id in ${tx(rows.map((r) => r.event_id))}`
      }
    })
}
