import { createHash } from 'node:crypto'
import { z } from 'zod'
export const filterSchema = z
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
export function parseAuthLog(line: string) {
  try {
    const row = JSON.parse(line)
    if (typeof row.time !== 'string' || !Number.isFinite(Date.parse(row.time))) return null
    const attributes: Record<string, string> = {}
    for (const key of [
      'level',
      'status',
      'path',
      'method',
      'msg',
      'error_code',
      'duration',
      'action',
      'login_method',
      'provider',
      'metering',
    ])
      if (['string', 'number', 'boolean'].includes(typeof row[key]))
        attributes[key] = String(row[key]).slice(0, 512)
    if (typeof row.auth_event?.actor_id === 'string')
      attributes['auth_event.actor_id'] = row.auth_event.actor_id
    if (typeof row.auth_event?.action === 'string')
      attributes['auth_event.action'] = row.auth_event.action.slice(0, 100)
    if (typeof row.auth_event?.traits?.provider === 'string')
      attributes['auth_event.traits.provider'] = row.auth_event.traits.provider.slice(0, 100)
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
