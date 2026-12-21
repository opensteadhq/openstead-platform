import { randomUUID } from 'node:crypto'
import type { Context } from 'hono'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, membership, type Env } from './security.ts'
import { MASKED_HEADER, resolveDrainTarget } from './audit-drain-delivery.ts'
import {
  openWebhookSecrets,
  sealWebhookSecrets,
  validateWebhookHeaders,
  webhookSigningSecretSchema,
} from './webhook-delivery.ts'
import { webhookEventTypeSchema, type WebhookEventRow } from './webhook-events.ts'

type Scope = { organizationId: number; organizationSlug: string; projectRef: string | null }
type EndpointRow = {
  id: string
  organization_id: number
  project_ref: string | null
  url: string
  description: string
  enabled: boolean
  event_types: string[]
  created_by: string
  created_at: Date
  secrets_encrypted: string
}
type DeliveryRow = {
  id: string
  event_id: string
  status: 'pending' | 'success' | 'failure' | 'skipped'
  response_code: number
  response_headers: Record<string, string>
  response_body: string | null
  error_message: string | null
  attempt_timestamp: Date
  type: WebhookEventRow['type']
  payload: Record<string, unknown>
  created_at: Date
}
const endpointId = (c: Context<Env>) => z.string().uuid().parse(c.req.param('id'))
async function scopeFor(c: Context<Env>): Promise<Scope> {
  let slug = c.req.param('slug'),
    projectRef: string | null = null
  if (!slug) {
    projectRef = z.string().min(1).parse(c.req.param('ref'))
    const [project] =
      await sql`select o.slug from openstead.projects p join openstead.organizations o on o.id=p.organization_id where p.ref=${projectRef}`
    if (!project) throw new HTTPException(404, { message: 'Project not found.' })
    slug = project.slug
  }
  const org = await membership(c.get('account').id, z.string().parse(slug), ['owner'])
  if (org.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, {
      message: 'Complete organization MFA verification before managing webhooks.',
    })
  return { organizationId: org.id, organizationSlug: org.slug, projectRef }
}
const attributes = z
  .object({
    url: z.string().url().max(2048),
    description: z.string().max(512).nullable().optional(),
    enabled: z.boolean().default(true),
    event_types: z
      .array(z.object({ type: z.union([webhookEventTypeSchema, z.literal('*')]) }))
      .min(1)
      .max(25),
    custom_headers: z.record(z.string(), z.string()).default({}),
    signing_secret: webhookSigningSecretSchema,
  })
  .strict()
const createBody = z
  .object({ data: z.object({ type: z.literal('endpoint'), attributes }) })
  .strict()
const patchBody = z
  .object({ data: z.object({ type: z.literal('endpoint'), attributes: attributes.partial() }) })
  .strict()
function serializeEndpoint(e: EndpointRow) {
  const secrets = openWebhookSecrets(e.secrets_encrypted)
  return {
    type: 'endpoint' as const,
    id: e.id,
    attributes: {
      id: e.id,
      url: e.url,
      enabled: e.enabled,
      description: e.description,
      event_types: e.event_types.map((type) => ({ type })),
      custom_headers: Object.fromEntries(
        Object.keys(secrets.custom_headers).map((k) => [k, MASKED_HEADER])
      ),
      created_by: e.created_by,
      created_at: e.created_at.toISOString(),
    },
  }
}
function serializeDelivery(d: DeliveryRow) {
  return {
    type: 'delivery' as const,
    id: d.id,
    attributes: {
      id: d.id,
      event_id: d.event_id,
      status: d.status,
      response_code: d.response_code,
      response_headers: d.response_headers,
      response_body: d.response_body,
      error_code: d.error_message ? 'delivery_failed' : null,
      error_message: d.error_message,
      attempt_timestamp: d.attempt_timestamp.toISOString(),
      event: { type: d.type, payload: d.payload, timestamp: d.created_at.toISOString() },
    },
  }
}
async function ownedEndpoint(scope: Scope, id: string) {
  const [e] = await sql<
    EndpointRow[]
  >`select * from openstead.webhook_endpoints where id=${id} and organization_id=${scope.organizationId} and project_ref is not distinct from ${scope.projectRef}`
  if (!e) throw new HTTPException(404, { message: 'Webhook endpoint not found.' })
  return e
}
async function ownedDelivery(scope: Scope, id: string) {
  const [d] = await sql<
    (DeliveryRow & { endpoint_id: string })[]
  >`select d.*,e.type,e.payload,e.created_at from openstead.webhook_deliveries d join openstead.webhook_endpoints p on p.id=d.endpoint_id join openstead.webhook_events e on e.id=d.event_id where d.id=${id} and p.organization_id=${scope.organizationId} and p.project_ref is not distinct from ${scope.projectRef}`
  if (!d) throw new HTTPException(404, { message: 'Webhook delivery not found.' })
  return d
}
const links = { prev: null, next: null }
export const webhooks = new Hono<Env>()
webhooks.use('*', authenticate)
for (const base of ['/organizations/:slug/webhooks', '/projects/:ref/webhooks']) {
  webhooks.get(base + '/endpoints', async (c) => {
    const scope = await scopeFor(c),
      limit = z.coerce.number().int().min(1).max(100).default(50).parse(c.req.query('page[limit]')),
      offset = z.coerce
        .number()
        .int()
        .min(0)
        .max(100000)
        .default(0)
        .parse(c.req.query('page[offset]'))
    const rows = await sql<
      EndpointRow[]
    >`select * from openstead.webhook_endpoints where organization_id=${scope.organizationId} and project_ref is not distinct from ${scope.projectRef} order by created_at,id limit ${limit} offset ${offset}`
    return c.json({ data: rows.map(serializeEndpoint), links })
  })
  webhooks.get(base + '/endpoints/:id', async (c) =>
    c.json({ data: serializeEndpoint(await ownedEndpoint(await scopeFor(c), endpointId(c))) })
  )
  for (const method of ['post', 'patch'] as const)
    webhooks[method](base + '/endpoints' + (method === 'patch' ? '/:id' : ''), async (c) => {
      const scope = await scopeFor(c),
        actor = c.get('account'),
        body = await c.req.json(),
        input = (method === 'post' ? createBody.parse(body) : patchBody.parse(body)).data.attributes
      if (input.url) await resolveDrainTarget(input.url)
      const saved = await sql.begin(async (tx) => {
        await tx`select id from openstead.organizations where id=${scope.organizationId} for update`
        const [owner] =
          await tx`select 1 from openstead.memberships where organization_id=${scope.organizationId} and user_id=${actor.id} and role='owner'`
        if (!owner) throw new HTTPException(403, { message: 'Only an owner can manage webhooks.' })
        const [current] =
          method === 'patch'
            ? await tx<
                EndpointRow[]
              >`select * from openstead.webhook_endpoints where id=${endpointId(c)} and organization_id=${scope.organizationId} and project_ref is not distinct from ${scope.projectRef} for update`
            : []
        if (method === 'patch' && !current)
          throw new HTTPException(404, { message: 'Webhook endpoint not found.' })
        const [{ count }] = await tx<
          { count: number }[]
        >`select count(*)::int as count from openstead.webhook_endpoints where organization_id=${scope.organizationId}`
        if (!current && count >= 20)
          throw new HTTPException(400, {
            message: 'Organizations support up to 20 webhook endpoints.',
          })
        const eventTypes = input.event_types?.map((e) => e.type) ?? current?.event_types ?? []
        if (scope.projectRef && eventTypes.some((t) => t !== '*' && !t.startsWith('v1.project.')))
          throw new HTTPException(400, {
            message: 'Project endpoints support only project events.',
          })
        const old = current ? openWebhookSecrets(current.secrets_encrypted) : null,
          headers = input.custom_headers ?? old?.custom_headers ?? {}
        try {
          validateWebhookHeaders(headers)
        } catch {
          throw new HTTPException(400, {
            message: 'Use up to 20 valid headers without transport or webhook signing headers.',
          })
        }
        for (const [name, value] of Object.entries(headers))
          if (value === MASKED_HEADER) {
            const original = Object.entries(old?.custom_headers ?? {}).find(
              ([key]) => key.toLowerCase() === name.toLowerCase()
            )
            if (!original)
              throw new HTTPException(400, { message: 'Enter a value for each new header.' })
            headers[name] = original[1]
          }
        const encrypted = sealWebhookSecrets({
          signing_secret: z
            .string()
            .min(32)
            .max(256)
            .parse(input.signing_secret ?? old?.signing_secret),
          custom_headers: headers,
        })
        const [row] = current
          ? await tx<
              EndpointRow[]
            >`update openstead.webhook_endpoints set url=${input.url ?? current.url},description=${input.description === undefined ? current.description : (input.description ?? '')},enabled=${input.enabled ?? current.enabled},event_types=${eventTypes},secrets_encrypted=${encrypted} where id=${current.id} returning *`
          : await tx<
              EndpointRow[]
            >`insert into openstead.webhook_endpoints(id,organization_id,project_ref,url,description,enabled,event_types,secrets_encrypted,created_by) values(${randomUUID()},${scope.organizationId},${scope.projectRef},${z.string().parse(input.url)},${input.description ?? ''},${input.enabled ?? true},${eventTypes},${encrypted},${actor.id}) returning *`
        await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${actor.id},${scope.organizationId},${current ? 'webhook.updated' : 'webhook.created'})`
        return row
      })
      return c.json({ data: serializeEndpoint(saved) }, method === 'post' ? 201 : 200)
    })
  webhooks.delete(base + '/endpoints/:id', async (c) => {
    const scope = await scopeFor(c),
      id = endpointId(c)
    await sql.begin(async (tx) => {
      await tx`select id from openstead.organizations where id=${scope.organizationId} for update`
      const [owner] =
        await tx`select 1 from openstead.memberships where organization_id=${scope.organizationId} and user_id=${c.get('account').id} and role='owner'`
      if (!owner) throw new HTTPException(403, { message: 'Only an owner can delete webhooks.' })
      const rows =
        await tx`delete from openstead.webhook_endpoints where id=${id} and organization_id=${scope.organizationId} and project_ref is not distinct from ${scope.projectRef} returning id`
      if (!rows.length) throw new HTTPException(404, { message: 'Webhook endpoint not found.' })
      await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${c.get('account').id},${scope.organizationId},'webhook.deleted')`
    })
    return c.json({ data: null })
  })
  webhooks.get(base + '/endpoints/:id/deliveries', async (c) => {
    const scope = await scopeFor(c),
      endpoint = await ownedEndpoint(scope, endpointId(c))
    const size = z.coerce.number().int().min(1).max(100).default(5).parse(c.req.query('page[size]'))
    const after = z.string().uuid().optional().parse(c.req.query('page[after]')),
      before = z.string().uuid().optional().parse(c.req.query('page[before]'))
    if (after && before) throw new HTTPException(400, { message: 'Use one pagination cursor.' })
    const conditions = [sql`d.endpoint_id=${endpoint.id}`]
    if (after || before) {
      const [anchor] =
        await sql`select seq from openstead.webhook_deliveries where id=${after ?? before!} and endpoint_id=${endpoint.id}`
      if (!anchor) throw new HTTPException(400, { message: 'Invalid delivery cursor.' })
      conditions.push(after ? sql`d.seq<${anchor.seq}` : sql`d.seq>${anchor.seq}`)
    }
    for (const [param, column] of [
      ['status', sql`d.status`],
      ['event.type', sql`e.type`],
    ] as const) {
      const value = c.req.query(`filter[${param}]`)
      if (value) {
        const match = value.match(/^(?:eq|in)\(([a-z0-9.,_-]+)\)$/)
        if (!match) throw new HTTPException(400, { message: 'Invalid delivery filter.' })
        conditions.push(sql`${column} in ${sql(match[1].split(','))}`)
      }
    }
    const response = c.req.query('filter[response_code]'),
      responsePredicates = {
        'and(gte(200),lt(300))': sql`d.response_code>=200 and d.response_code<300`,
        'and(gte(400),lt(500))': sql`d.response_code>=400 and d.response_code<500`,
        'and(gte(500),lt(600))': sql`d.response_code>=500 and d.response_code<600`,
        'eq(0)': sql`d.response_code=0`,
      }
    if (response) {
      const predicate = Object.entries(responsePredicates).find(([key]) => key === response)
      if (!predicate) throw new HTTPException(400, { message: 'Invalid response-code filter.' })
      conditions.push(predicate[1])
    }
    const time = c.req.query('filter[attempt_timestamp]')
    if (time) {
      const match = time.match(/^gte\((.+)\)$/)
      const date = z.string().datetime({ offset: true }).parse(match?.[1])
      conditions.push(sql`d.attempt_timestamp>=${new Date(date)}`)
    }
    const where = conditions.reduce((a, b) => sql`${a} and ${b}`)
    const rows = await sql<
      DeliveryRow[]
    >`select d.*,e.type,e.payload,e.created_at from openstead.webhook_deliveries d join openstead.webhook_events e on e.id=d.event_id where ${where} order by d.seq desc limit ${size}`
    return c.json({ data: rows.map(serializeDelivery), links })
  })
  webhooks.get(base + '/deliveries/:id', async (c) =>
    c.json({ data: serializeDelivery(await ownedDelivery(await scopeFor(c), endpointId(c))) })
  )
  for (const replay of [false, true])
    webhooks.post(base + (replay ? '/deliveries/:id/retry' : '/endpoints/:id/test'), async (c) => {
      const scope = await scopeFor(c),
        id = endpointId(c),
        delivery = replay ? await ownedDelivery(scope, id) : null,
        endpoint = await ownedEndpoint(scope, delivery?.endpoint_id ?? id)
      const body = replay ? {} : await c.req.json().catch(() => ({}))
      const testType = replay
        ? undefined
        : z
            .object({
              data: z
                .object({
                  type: z.literal('event'),
                  attributes: z.object({ type: webhookEventTypeSchema }),
                })
                .optional(),
            })
            .parse(body).data?.attributes.type
      await sql.begin(async (tx) => {
        await tx`select id from openstead.organizations where id=${scope.organizationId} for update`
        const [owner] =
          await tx`select 1 from openstead.memberships where organization_id=${scope.organizationId} and user_id=${c.get('account').id} and role='owner'`
        if (!owner)
          throw new HTTPException(403, {
            message: 'Only an owner can send or replay webhook events.',
          })
        const [locked] = await tx<
          EndpointRow[]
        >`select * from openstead.webhook_endpoints where id=${endpoint.id} for update`
        if (!locked) throw new HTTPException(404, { message: 'Webhook endpoint not found.' })
        if (!locked.enabled)
          throw new HTTPException(409, { message: 'Enable the endpoint before sending events.' })
        const [{ count }] = await tx<
          { count: number }[]
        >`select count(*)::int as count from openstead.webhook_manual_actions where endpoint_id=${locked.id} and created_at>now()-interval '60 seconds'`
        if (count >= 10) throw new HTTPException(429, { message: 'Too Many Requests' })
        await tx`insert into openstead.webhook_manual_actions(endpoint_id) values(${locked.id})`
        if (delivery) {
          await tx`update openstead.webhook_deliveries set status='pending',attempts=0,replay_count=replay_count+1,next_attempt_at=now(),attempt_timestamp=now() where id=${delivery.id}`
        } else {
          const type =
            testType ??
            locked.event_types.find((t) => t !== '*') ??
            (scope.projectRef ? 'v1.project.created' : 'v1.organization.member.added')
          if (scope.projectRef && !type.startsWith('v1.project.'))
            throw new HTTPException(400, { message: 'Choose a project event.' })
          const eventId = randomUUID()
          await tx`insert into openstead.webhook_events(id,source_key,organization_id,project_ref,type,payload) values(${eventId},${'test:' + eventId},${scope.organizationId},${scope.projectRef},${type},${tx.json(
            {
              is_test: true,
              organization_id: scope.organizationId,
              organization_slug: scope.organizationSlug,
              project_ref: scope.projectRef,
            }
          )})`
          await tx`insert into openstead.webhook_deliveries(id,endpoint_id,event_id) values(${randomUUID()},${locked.id},${eventId})`
        }
      })
      return c.json({ data: null }, 202)
    })
}
