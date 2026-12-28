import { runtimeProjectScope } from './runtime-project-scope.ts'
import { mergeDrainConfig } from './project-log-drain-config.ts'
import { Hono } from 'hono'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { sql } from './database.ts'
import { acceptAddon } from './project-addon-billing.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import {
  drainConfigSchema,
  resolveDrainTarget,
  sealDrainConfig,
  openDrainConfig,
  maskedDrainConfig,
  deliverAuditBatch,
} from './audit-drain-delivery.ts'
import { serviceLogBatch } from './project-service-logs.ts'
export const projectLogDrains = new Hono<Env>()
const base = '/platform/projects/:ref/analytics/log-drains'
const body = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: z.string().max(500).default(''),
    type: z.literal('webhook'),
    config: drainConfigSchema,
  })
  .strict()
async function access(c: Parameters<typeof authenticate>[0], write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  return p
}
function wire(r: Record<string, any>) {
  return {
    id: r.token,
    token: r.token,
    name: r.name,
    description: r.description,
    type: 'webhook',
    config: maskedDrainConfig(openDrainConfig(r.config_encrypted)),
    metadata: { project_ref: r.project_ref },
    last_error: r.last_error,
  }
}
projectLogDrains.get(base, authenticate, async (c) => {
  const p = await access(c)
  return c.json(
    (await sql`select * from openstead.project_log_drains where project_ref=${p.ref}`).map(wire)
  )
})
for (const method of ['post', 'put'] as const)
  projectLogDrains[method](method === 'post' ? base : base + '/:token', authenticate, async (c) => {
    const p = await access(c, true),
      b = body.parse(await c.req.json())
    await resolveDrainTarget(b.config.url)
    if (method === 'post') {
      const r = await sql.begin(async (tx) => {
        const [drain] =
          await tx`insert into openstead.project_log_drains(project_ref,name,description,config_encrypted,cursor_time) values(${p.ref},${b.name},${b.description},${sealDrainConfig(b.config)},${Date.now() * 1000}) returning *`
        await acceptAddon(
          tx,
          p.ref,
          c.get('account').id,
          'log_drain',
          drain.token,
          c.req.header('X-Openstead-Monthly-Cents')
        )
        return drain
      })
      return c.json(wire(r), 201)
    }
    const token = z.string().uuid().parse(c.req.param('token'))
    const [existing] =
      await sql`select config_encrypted from openstead.project_log_drains where token=${token} and project_ref=${p.ref}`
    if (!existing) throw new HTTPException(404, { message: 'Log drain not found.' })
    const merged = mergeDrainConfig(b.config, openDrainConfig(existing.config_encrypted))
    const [r] =
      await sql`update openstead.project_log_drains set name=${b.name},description=${b.description},config_encrypted=${sealDrainConfig(merged)} where token=${token} and project_ref=${p.ref} returning *`
    if (!r) throw new HTTPException(404, { message: 'Log drain not found.' })
    return c.json(wire(r))
  })
projectLogDrains.delete(base + '/:token', authenticate, async (c) => {
  const p = await access(c, true),
    token = z.string().uuid().parse(c.req.param('token'))
  await sql`delete from openstead.project_log_drains where project_ref=${p.ref} and token=${token}`
  return c.json({})
})
projectLogDrains.post(base + '/:token/test', authenticate, async (c) => {
  const p = await access(c, true),
    token = z.string().uuid().parse(c.req.param('token'))
  const [r] =
    await sql`select * from openstead.project_log_drains where project_ref=${p.ref} and token=${token}`
  if (!r) throw new HTTPException(404, { message: 'Log drain not found.' })
  try {
    await deliverAuditBatch(
      openDrainConfig(r.config_encrypted),
      [
        {
          event_message: 'Openstead log drain test',
          project_ref: p.ref,
          timestamp: new Date().toISOString(),
        },
      ],
      crypto.randomUUID()
    )
  } catch {
    return c.json({
      'connected?': false,
      reason:
        'Destination did not accept the test. Check its URL, protocol, authentication and receiver logs.',
    })
  }
  return c.json({ success: true, 'connected?': true })
})
let running = false
export async function runProjectLogDrains() {
  if (running) return
  running = true
  const lock = await sql.reserve()
  try {
    const [held] = await lock`select pg_try_advisory_lock(714069) as acquired`
    if (!held.acquired) return
    try {
      const drains =
        await sql`select d.* from openstead.project_log_drains d join openstead.projects p on p.ref=d.project_ref where p.status='ACTIVE_HEALTHY' and d.next_attempt<=now() and ${runtimeProjectScope('d.project_ref')} order by d.next_attempt limit 10`
      for (const d of drains) {
        try {
          const events = serviceLogBatch(d.project_ref, Number(d.cursor_time), d.cursor_id)
          if (!events.length) continue
          const last = events[events.length - 1]
          const delivery = d.token + ':' + last.id
          await deliverAuditBatch(openDrainConfig(d.config_encrypted), events, delivery)
          await sql`update openstead.project_log_drains set cursor_time=${last.timestamp},cursor_id=${last.id},attempts=0,last_error=null,next_attempt=now() where token=${d.token}`
        } catch {
          await sql`update openstead.project_log_drains set attempts=least(attempts+1,10),next_attempt=now()+least(3600,power(2,least(attempts+1,10))) * interval '1 second',last_error='Delivery failed; retry scheduled.' where token=${d.token}`
        }
      }
    } finally {
      await lock`select pg_advisory_unlock(714069)`
    }
  } finally {
    lock.release()
    running = false
  }
}
