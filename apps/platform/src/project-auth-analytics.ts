import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import postgres from 'postgres'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { runtimeSettings, openRuntimeSecrets } from './project-runtime.ts'

export const projectAuthAnalytics = new Hono<Env>()
const filterSchema = z
  .object({
    search_query: z.string().max(256).optional(),
    status_code: z
      .object({
        server_error: z.boolean().optional(),
        client_error: z.boolean().optional(),
        redirection: z.boolean().optional(),
        success: z.boolean().optional(),
      })
      .strict()
      .optional(),
    severity: z
      .object({
        error: z.boolean().optional(),
        warning: z.boolean().optional(),
        info: z.boolean().optional(),
      })
      .strict()
      .optional(),
    endpoints: z
      .object({
        admin: z.boolean().optional(),
        signup: z.boolean().optional(),
        authentication: z.boolean().optional(),
        recover: z.boolean().optional(),
        user: z.boolean().optional(),
        logout: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
const querySchema = z
  .object({
    start: z.string().datetime({ offset: true }),
    end: z.string().datetime({ offset: true }),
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
export function parseAuthLog(line: string) {
  try {
    const row = JSON.parse(line)
    if (typeof row.time !== 'string' || !Number.isFinite(Date.parse(row.time))) return null
    const attributes: Record<string, string> = {}
    for (const key of ['level', 'status', 'path', 'method', 'msg', 'error_code'])
      if (['string', 'number'].includes(typeof row[key]))
        attributes[key] = String(row[key]).slice(0, 512)
    if (typeof row.auth_event?.actor_id === 'string')
      attributes['auth_event.actor_id'] = row.auth_event.actor_id
    // Only request metadata is returned. Native error text may contain addresses or credentials.
    const message = JSON.stringify(attributes)
    return {
      id: createHash('sha256').update(line).digest('hex'),
      timestamp: Date.parse(row.time) * 1000,
      event_message: message,
      source: 'auth_logs',
      severity_text: attributes.level ?? 'info',
      log_attributes: attributes,
      metadata: attributes,
      ...attributes,
      status: attributes.status ?? '',
      level: attributes.level ?? 'info',
      path: attributes.path ?? '',
    }
  } catch {
    return null
  }
}
export function matchesAuthLog(
  row: NonNullable<ReturnType<typeof parseAuthLog>>,
  filters: z.infer<typeof filterSchema>
) {
  if (
    filters.search_query &&
    !row.event_message.toLowerCase().includes(filters.search_query.toLowerCase())
  )
    return false
  const status = Number(row.status),
    level = row.level
  const categories = {
    server_error: status >= 500,
    client_error: status >= 400 && status < 500,
    redirection: status >= 300 && status < 400,
    success: status >= 200 && status < 300,
  }
  const severity = {
    error: level === 'error' || level === 'fatal' || status >= 500,
    warning: level === 'warning' || (status >= 400 && status < 500),
    info: !['error', 'fatal', 'warning'].includes(level) && !(status >= 400),
  }
  const endpoints = {
    admin: '/admin',
    signup: '/signup|/invite|/verify',
    authentication: '/token|/authorize|/callback|/otp|/magiclink',
    recover: '/recover',
    user: '/user',
    logout: '/logout',
  }
  for (const [selection, values] of [
    [filters.status_code, categories],
    [filters.severity, severity],
  ] as const)
    if (
      selection &&
      Object.values(selection).some(Boolean) &&
      !Object.entries(selection).some(([key, on]) => on && Reflect.get(values, key))
    )
      return false
  if (
    filters.endpoints &&
    Object.values(filters.endpoints).some(Boolean) &&
    !Object.entries(filters.endpoints).some(
      ([key, on]) => on && new RegExp(Reflect.get(endpoints, key)).test(row.path ?? '')
    )
  )
    return false
  return true
}
projectAuthAnalytics.get('/platform/projects/:ref/auth/logs', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'), false)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (!p.auth_port) throw new HTTPException(503, { message: 'Project Auth is not running.' })
  const q = querySchema.parse(c.req.query())
  if (q.kind === 'responses' || q.kind === 'errors') {
    const result =
      q.kind === 'responses'
        ? await sql`select method,path,status as status_code,sum(requests)::float8 as count from openstead.project_auth_metrics where project_ref=${p.ref} and bucket>=${q.start}::timestamptz and bucket<=${q.end}::timestamptz and status>=400 group by method,path,status order by count desc limit 10`
        : await sql`select error_code,sum(requests)::float8 as count from openstead.project_auth_metrics where project_ref=${p.ref} and bucket>=${q.start}::timestamptz and bucket<=${q.end}::timestamptz and status>=400 and error_code<>'' group by error_code order by count desc limit 10`
    return c.json({ result, error: null })
  }
  // Bound reads to the engine's rotated container logs; never execute client analytics SQL.
  const command = await promisify(execFile)(
    'docker',
    [
      '--context',
      runtimeSettings.OPENSTEAD_DOCKER_CONTEXT,
      'logs',
      '--since',
      q.start,
      '--until',
      q.end,
      '--tail',
      '150',
      `openstead-project-${p.ref}-auth`,
    ],
    { timeout: 5000, maxBuffer: 256 * 1024 }
  )
  const output = command.stdout + '\n' + command.stderr
  const rows = output
    .split('\n')
    .flatMap((line) => {
      const row = parseAuthLog(line)
      return row &&
        row.timestamp < Date.parse(q.end) * 1000 &&
        (!q.id || row.id === q.id) &&
        matchesAuthLog(row, q.filters)
        ? [row]
        : []
    })
    .sort((a, b) => b.timestamp - a.timestamp)
  if (q.kind !== 'list' && output.trim().split('\n').length >= 150)
    throw new HTTPException(422, {
      message:
        'This range exceeds the Auth log preview limit. Narrow the time range to view exact counts.',
    })
  if (q.kind === 'count') return c.json({ result: [{ count: rows.length }], error: null })
  if (q.kind === 'chart') {
    const buckets = new Map<
      number,
      { timestamp: number; ok_count: number; error_count: number; warning_count: number }
    >()
    const unit = Date.parse(q.end) - Date.parse(q.start) > 12 * 3600000 ? 3600000 : 60000
    for (const row of rows) {
      const timestamp = Math.floor(row.timestamp / 1000 / unit) * unit * 1000
      const value = buckets.get(timestamp) ?? {
        timestamp,
        ok_count: 0,
        error_count: 0,
        warning_count: 0,
      }
      const status = Number(row.status)
      if (status >= 500 || ['error', 'fatal'].includes(row.level)) value.error_count++
      else if (status >= 400 || row.level === 'warning') value.warning_count++
      else value.ok_count++
      buckets.set(timestamp, value)
    }
    return c.json({
      result: [...buckets.values()].sort((a, b) => a.timestamp - b.timestamp),
      error: null,
    })
  }
  return c.json({ result: rows.slice(0, q.limit), error: null })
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
