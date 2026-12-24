import { authLogCollectionFailure } from './project-auth-log-collector.ts'
import { filterSchema } from './project-auth-log-format.ts'
import { readDurableAuthLogs } from './project-auth-log-store.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import postgres from 'postgres'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { openRuntimeSecrets } from './project-runtime.ts'

export const projectAuthAnalytics = new Hono<Env>()
const querySchema = z
  .object({
    start: z.string().datetime({ offset: true }),
    end: z.string().datetime({ offset: true }),
    before: z
      .string()
      .regex(/^\d{15,16}:[a-f0-9]{64}$/)
      .optional(),
    id: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    kind: z.enum(['list', 'count', 'chart', 'responses', 'errors']).default('list'),
    limit: z.coerce.number().int().min(1).max(1000).default(100),
    filters: z
      .string()
      .max(4096)
      .default('{}')
      .transform((v, ctx) => {
        try {
          return JSON.parse(v)
        } catch {
          ctx.addIssue({ code: 'custom', message: 'Use valid JSON filters.' })
          return z.NEVER
        }
      })
      .pipe(filterSchema),
  })
  .refine(
    (v) =>
      Date.parse(v.start) <= Date.parse(v.end) &&
      Date.parse(v.end) - Date.parse(v.start) <= 7 * 86400000,
    'Select a time range of up to seven days.'
  )
projectAuthAnalytics.get('/platform/projects/:ref/auth/logs', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'), false)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  const q = querySchema.parse(c.req.query())
  if (q.kind === 'responses' || q.kind === 'errors') {
    const result =
      q.kind === 'responses'
        ? await sql`select method,path,status as status_code,sum(requests)::float8 as count from openstead.project_auth_metrics where project_ref=${p.ref} and bucket>=${q.start}::timestamptz and bucket<=${q.end}::timestamptz and status>=400 group by method,path,status order by count desc limit 10`
        : await sql`select error_code,sum(requests)::float8 as count from openstead.project_auth_metrics where project_ref=${p.ref} and bucket>=${q.start}::timestamptz and bucket<=${q.end}::timestamptz and status>=400 and error_code<>'' group by error_code order by count desc limit 10`
    return c.json({ result, error: null })
  }
  if (p.status === 'ACTIVE_HEALTHY' && authLogCollectionFailure(p.ref))
    throw new HTTPException(503, { message: authLogCollectionFailure(p.ref) })
  return c.json({ result: readDurableAuthLogs(p.ref, q), error: null })
})
projectAuthAnalytics.get(
  '/platform/projects/:ref/analytics/endpoints/auth.metrics',
  authenticate,
  async (c) => {
    const p = await projectAccess(c.get('account').id, c.req.param('ref'), false)
    if (p.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    if (!p.auth_port || !p.runtime_secrets)
      throw new HTTPException(503, { message: 'Project Auth is not running.' })
    const secret = openRuntimeSecrets(p.runtime_secrets)
    const db = postgres({
      host: '127.0.0.1',
      port: p.db_port!,
      username: 'openstead_admin',
      password: secret.adminPassword,
      database: 'postgres',
      max: 1,
      connect_timeout: 3,
      connection: { statement_timeout: 3000 },
    })
    try {
      const result = []
      for (const [period, hours] of [
        ['current', 0],
        ['previous', 24],
      ] as const) {
        const end = new Date(Date.now() - hours * 3600000).toISOString(),
          start = new Date(Date.parse(end) - 86400000).toISOString()
        const [counts] =
          await sql`select coalesce(sum(requests),0)::float8 as auth_total_requests,coalesce(sum(requests) filter(where status>=400),0)::float8 as auth_total_errors,coalesce(sum(requests) filter(where path='/recover' and status<400),0)::float8 as password_reset_requests from openstead.project_auth_metrics where project_ref=${p.ref} and bucket>=${start}::timestamptz and bucket<${end}::timestamptz`
        const [users] =
          await db`select count(*) filter(where payload->>'action'='user_signedup')::int as sign_up_count,count(distinct payload->>'actor_id') filter(where payload->>'action' in ('login','user_logged_in','token_refreshed'))::int as active_users from auth.audit_log_entries where created_at>=${start}::timestamptz and created_at<${end}::timestamptz`
        const api = {
          api_total_requests: counts.auth_total_requests,
          api_error_requests: counts.auth_total_errors,
        }
        result.push({ period, ...counts, ...users, ...api })
      }
      return c.json({ result, error: null })
    } finally {
      await db.end()
    }
  }
)
let lastRetentionCleanup = 0
export async function recordAuthRequest(
  ref: string,
  path: string,
  method: string,
  status: number,
  errorCode: string
) {
  const normalized = path.replace(
    /(\/(?:authorizations|clients|users|passkeys))\/[A-Za-z0-9_-]{20,}/g,
    '$1/:id'
  )
  const metricPath =
    /^\/(?:token|signup|recover|verify|otp|magiclink|reauthenticate|invite|logout|authorize|callback|health|settings|user(?:\/(?:identities|factors))?|admin\/(?:users(?:\/:id(?:\/factors)?)?|oauth\/clients(?:\/:id(?:\/regenerate_secret)?)?)|oauth\/(?:authorize|token|userinfo|clients\/register|authorizations\/:id(?:\/consent)?)|passkeys(?:\/(?:$|:id|(?:registration|authentication)\/(?:options|verify)))?|\.well-known\/(?:openid-configuration|oauth-authorization-server|jwks\.json))$/.test(
      normalized
    )
      ? normalized
      : '/other'
  await sql`insert into openstead.project_auth_metrics(project_ref,bucket,path,method,status,error_code,requests) values(${ref},date_trunc('minute',now()),${metricPath},${method},${status},${/^[a-z0-9_]{1,100}$/i.test(errorCode) ? errorCode : ''},1) on conflict(project_ref,bucket,path,method,status,error_code) do update set requests=openstead.project_auth_metrics.requests+1`
  if (Date.now() - lastRetentionCleanup > 60000) {
    lastRetentionCleanup = Date.now()
    await sql`delete from openstead.project_auth_metrics where bucket<now()-interval '7 days'`
  }
}
