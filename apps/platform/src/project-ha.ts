import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { config } from './config.ts'
import { authenticate, membership, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { docker, runtimeSettings } from './project-runtime.ts'
export const HA_IMAGE = 'openstead-local-ha:a0e8997'
const settings = z
  .object({
    OPENSTEAD_HIGH_AVAILABILITY: z.enum(['disabled', 'multigres-local']).default('disabled'),
  })
  .parse(process.env)
export const haEnabled = settings.OPENSTEAD_HIGH_AVAILABILITY === 'multigres-local'
if (haEnabled && config.NODE_ENV === 'production')
  throw Error('The local HA test adapter cannot run in production.')
export const HA_MEMORY = 3 * 1024 ** 3
export async function haEligibility() {
  let image = false
  if (haEnabled)
    try {
      await docker(['image', 'inspect', HA_IMAGE])
      image = true
    } catch {}
  return {
    available: haEnabled && image && runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER === 'docker',
    provider: 'multigres-local',
    nodes: 3,
    failure_domains: 1,
    monthly_cost: 0,
    reason:
      config.NODE_ENV === 'production'
        ? 'High availability is not available on this deployment. Standard projects use the shared regional runtime. The local Multigres adapter is for failover testing only.'
        : !haEnabled
          ? 'The Multigres runtime is not configured.'
          : !image
            ? 'The pinned Multigres runtime image is not installed.'
            : 'Local failover testing only. All three database nodes share this computer; host and availability-zone failures are not covered.',
  }
}
export const projectHa = new Hono<Env>()
projectHa.get(
  '/platform/organizations/:slug/high-availability/eligibility',
  authenticate,
  async (c) => {
    const org = await membership(c.get('account').id, c.req.param('slug'))
    if (org.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    const result = await haEligibility()
    return c.json({ ...result, can_create: ['owner', 'administrator'].includes(org.role) })
  }
)
projectHa.get('/platform/projects/:ref/ha-admin/v1/:resource', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (!p.high_availability || !p.ha_admin_port)
    throw new HTTPException(409, {
      message: 'This project does not have a configured high-availability cluster.',
    })
  const resource = z.enum(['poolers', 'gateways']).parse(c.req.param('resource'))
  try {
    const published = await docker(['port', 'openstead-project-' + p.ref + '-db', '15000/tcp'])
    if (published !== '127.0.0.1:' + p.ha_admin_port) throw Error('Cluster endpoint changed')
    const response = await fetch(`http://127.0.0.1:${p.ha_admin_port}/api/v1/${resource}`, {
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    })
    if (!response.ok) throw Error('Cluster unavailable')
    const data = await response.json()
    if (resource === 'gateways')
      return c.json(
        z.object({ gateways: z.array(z.object({}).passthrough()).default([]) }).parse(data)
      )
    const topology = z
      .object({
        poolers: z
          .array(
            z
              .object({
                id: z
                  .object({
                    cell: z.string().regex(/^[a-zA-Z0-9_-]+$/),
                    name: z.string().regex(/^[a-zA-Z0-9_-]+$/),
                  })
                  .passthrough(),
              })
              .passthrough()
          )
          .default([]),
      })
      .parse(data)
    const poolers = await Promise.all(
      topology.poolers.map(async (pooler) => {
        try {
          const health = await fetch(
            `http://127.0.0.1:${p.ha_admin_port}/api/v1/poolers/${pooler.id.cell}/${pooler.id.name}/status`,
            { signal: AbortSignal.timeout(1500), redirect: 'error' }
          )
          if (!health.ok) throw Error('Pooler unavailable')
          return pooler
        } catch {
          return { ...pooler, servingStatus: 'DISABLED' }
        }
      })
    )
    return c.json({ poolers })
  } catch {
    throw new HTTPException(503, {
      message: 'Cluster topology is unavailable. Retry after checking the runtime.',
    })
  }
})
