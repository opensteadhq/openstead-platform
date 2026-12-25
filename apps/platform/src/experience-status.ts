import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, membership, type Env } from './security.ts'
import { config } from './config.ts'
export const experienceStatus = new Hono<Env>()
experienceStatus.get('/platform/status', async (c) => {
  await sql`select 1`
  const authHealthy = await fetch(new URL('health', config.AUTH_URL.replace(/\/?$/, '/')), {
    signal: AbortSignal.timeout(3000),
  })
    .then((response) => response.ok)
    .catch(() => false)
  const url = config.SITE_URL + '/support/new'
  const incidents = authHealthy
    ? []
    : [
        {
          id: 'account-auth-unavailable',
          name: 'Account authentication is unavailable',
          url,
          last_update_at: new Date().toISOString(),
          last_update_message:
            'The account authentication health check failed. Project runtimes are monitored separately.',
          status: 'investigating',
          current_worst_impact: 'partial_outage',
          visible: true,
          show_banner: true,
          affected_components: [
            {
              id: 'account-auth',
              name: 'Openstead account authentication',
              current_status: 'partial_outage',
            },
          ],
        },
      ]
  return c.json({
    page_title: 'Openstead status',
    scope:
      'Account API database and account authentication; project runtimes are monitored separately.',
    page_url: config.SITE_URL + '/api/status-page',
    ongoing_incidents: incidents,
    in_progress_maintenances: [],
    scheduled_maintenances: [],
  })
})
experienceStatus.get('/platform/projects-resource-warnings', authenticate, async (c) => {
  const q = z
    .object({
      ref: z
        .string()
        .regex(/^[a-f0-9]{20}$/)
        .optional(),
      slug: z.string().max(150).optional(),
    })
    .parse(c.req.query())
  if (!q.ref && !q.slug)
    throw new HTTPException(400, { message: 'Select an organization or project.' })
  if (q.slug) {
    const organization = await membership(c.get('account').id, q.slug)
    if (organization.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, {
        message: 'Complete MFA verification to view this organization.',
      })
  }
  const projects =
    await sql`select p.ref from openstead.projects p join openstead.memberships m on m.organization_id=p.organization_id join openstead.organizations o on o.id=p.organization_id where m.user_id=${c.get('account').id} and p.status='ACTIVE_HEALTHY' and (${q.ref ?? null}::text is null or p.ref=${q.ref ?? null}) and (${q.slug ?? null}::text is null or o.slug=${q.slug ?? null})`
  const results = []
  for (const p of projects) {
    const [r] =
      await sql`select * from openstead.project_resource_metrics where project_ref=${p.ref} and sampled_at>now()-interval '5 minutes' order by sampled_at desc limit 1`
    const severity = (n: number) => (n >= 95 ? 'critical' : n >= 80 ? 'warning' : null)
    results.push({
      project: p.ref,
      is_readonly_mode_enabled: false,
      need_pitr: null,
      disk_io_exhaustion: null,
      disk_space_exhaustion: r?.disk_capacity
        ? severity(
            ((Number(r.database_bytes) + Number(r.disk_system) + Number(r.disk_wal)) /
              Number(r.disk_capacity)) *
              100
          )
        : null,
      cpu_exhaustion: r ? severity(Number(r.cpu_percent)) : null,
      memory_and_swap_exhaustion: r ? severity(Number(r.ram_percent)) : null,
      auth_rate_limit_exhaustion: null,
      auth_restricted_email_sending: null,
      auth_email_offender: null,
    })
  }
  return c.json(results)
})
