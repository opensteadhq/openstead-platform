import { HTTPException } from 'hono/http-exception'
import type { Context } from 'hono'
import { sql } from './database.ts'
import type { Env } from './security.ts'

export type TokenGrant = {
  permissions: string[]
  organizationIds: string[] | null
  projectRefs: string[] | null
}
// The same descriptors drive enforcement and the endpoint list shown by the original token UI.
export const tokenEndpoints = [
  { method: 'POST', path: '/platform/projects/{ref}/mcp', permission: 'project_config_read' },
  ...[
    'customer',
    'tax-ids',
    'payments',
    'billing/plans',
    'billing/credits/balance',
    'billing/credits/ledger',
    'billing/invoices',
    'billing/invoices/upcoming',
    'billing/invoices/{invoice_id}',
    'billing/invoices/{invoice_id}/receipt',
  ].map((path) => ({
    method: 'GET' as const,
    path: `/platform/organizations/{slug}/${path}`,
    permission: 'billing_read',
  })),
  {
    method: 'POST',
    path: '/platform/organizations/{slug}/billing/credits/orders/{id}/refund',
    permission: 'billing_write',
  },
  {
    method: 'HEAD',
    path: '/platform/organizations/{slug}/billing/invoices',
    permission: 'billing_read',
  },
  ...(['PUT', 'POST', 'DELETE'] as const).flatMap((method) =>
    [
      'customer',
      'payments',
      'payments/default',
      'payments/setup-intent',
      'billing/subscription',
      'billing/subscription/preview',
      'billing/subscription/confirm',
      'billing/checkout',
      'billing/portal',
      'billing/credits/top-up',
      'billing/credits/preview',
      'billing/credits/redeem',
      'billing/invoices/{invoice_id}/payment-link',
    ].map((path) => ({
      method,
      path: `/platform/organizations/{slug}/${path}`,
      permission: 'billing_write',
    }))
  ),
  ...[
    '/platform/organizations/{slug}/usage',
    '/platform/organizations/{slug}/usage/daily',
    '/platform/organizations/{slug}/billing/subscription',
  ].map((path) => ({ method: 'GET' as const, path, permission: 'billing_read' })),
  ...(['GET', 'POST'] as const).map((method) => ({
    method,
    path: '/v1/projects/{ref}/branches',
    permission: method === 'GET' ? 'project_config_read' : 'project_config_write',
  })),
  ...(['GET', 'PATCH', 'DELETE'] as const).map((method) => ({
    method,
    path: '/v1/branches/{ref}',
    permission: method === 'GET' ? 'project_config_read' : 'project_config_write',
  })),
  { method: 'GET', path: '/v1/branches/{ref}/diff', permission: 'project_config_write' },
  ...['reset', 'merge', 'push'].map((action) => ({
    method: 'POST',
    path: `/v1/branches/{ref}/${action}`,
    permission: 'project_config_write',
  })),
  ...['analytics-buckets', 'vector-buckets'].flatMap((kind) => [
    ...(['GET', 'POST'] as const).map((method) => ({
      method,
      path: `/platform/storage/{ref}/${kind}`,
      permission: method === 'GET' ? 'storage_read' : 'storage_write',
    })),
    ...(['GET', 'DELETE'] as const).map((method) => ({
      method,
      path: `/platform/storage/{ref}/${kind}/{id}`,
      permission: method === 'GET' ? 'storage_read' : 'storage_write',
    })),
  ]),
  ...[
    '/vector-buckets/{id}/indexes',
    '/analytics-buckets/{id}/namespaces',
    '/analytics-buckets/{id}/namespaces/{namespace}/tables',
  ].flatMap((path) =>
    (['GET', 'POST'] as const).map((method) => ({
      method,
      path: `/platform/storage/{ref}${path}`,
      permission: method === 'GET' ? 'storage_read' : 'storage_write',
    }))
  ),
  ...[
    '/vector-buckets/{id}/indexes/{index}',
    '/analytics-buckets/{id}/namespaces/{namespace}',
    '/analytics-buckets/{id}/namespaces/{namespace}/tables/{table}',
  ].map((path) => ({
    method: 'DELETE' as const,
    path: `/platform/storage/{ref}${path}`,
    permission: 'storage_write',
  })),

  ...(['GET', 'POST', 'DELETE'] as const).map((method) => ({
    method,
    path: '/v1/projects/{ref}/secrets',
    permission: method === 'GET' ? 'edge_functions_secrets_read' : 'edge_functions_secrets_write',
  })),
  {
    method: 'GET',
    path: '/platform/projects/{ref}/analytics/endpoints/functions.combined-stats',
    permission: 'analytics_usage_read',
  },
  { method: 'GET', path: '/v1/projects/{ref}/functions', permission: 'edge_functions_read' },
  {
    method: 'POST',
    path: '/v1/projects/{ref}/functions/deploy',
    permission: 'edge_functions_write',
  },
  ...(['GET', 'PATCH', 'DELETE'] as const).map((method) => ({
    method,
    path: '/v1/projects/{ref}/functions/{slug}',
    permission: method === 'GET' ? 'edge_functions_read' : 'edge_functions_write',
  })),
  {
    method: 'GET',
    path: '/v1/projects/{ref}/functions/{slug}/body',
    permission: 'edge_functions_read',
  },

  {
    method: 'GET',
    path: '/platform/projects/{ref}/config/realtime',
    permission: 'realtime_config_read',
  },
  {
    method: 'PATCH',
    path: '/platform/projects/{ref}/config/realtime',
    permission: 'realtime_config_write',
  },
  {
    method: 'GET',
    path: '/platform/projects/{ref}/config/storage',
    permission: 'storage_config_read',
  },
  {
    method: 'PATCH',
    path: '/platform/projects/{ref}/config/storage',
    permission: 'storage_config_write',
  },
  ...(['GET', 'POST'] as const).map((method) => ({
    method,
    path: '/platform/storage/{ref}/buckets',
    permission: method === 'GET' ? 'storage_read' : 'storage_write',
  })),
  ...(['GET', 'PATCH', 'DELETE'] as const).map((method) => ({
    method,
    path: '/platform/storage/{ref}/buckets/{id}',
    permission: method === 'GET' ? 'storage_read' : 'storage_write',
  })),
  {
    method: 'POST',
    path: '/platform/storage/{ref}/buckets/{id}/empty',
    permission: 'storage_write',
  },
  {
    method: 'DELETE',
    path: '/platform/storage/{ref}/buckets/{id}/objects',
    permission: 'storage_write',
  },
  ...(['list', 'list-v2', 'sign', 'sign-multi', 'public-url'] as const).map((action) => ({
    method: 'POST' as const,
    path: `/platform/storage/{ref}/buckets/{id}/objects/${action}`,
    permission: 'storage_read',
  })),
  ...(['move', 'copy'] as const).map((action) => ({
    method: 'POST' as const,
    path: `/platform/storage/{ref}/buckets/{id}/objects/${action}`,
    permission: 'storage_write',
  })),
  ...(['GET', 'PUT', 'DELETE'] as const).map((method) => ({
    method,
    path: '/platform/storage/{ref}/buckets/{id}/lifecycle',
    permission: method === 'GET' ? 'storage_read' : 'storage_write',
  })),
  ...(['GET', 'POST'] as const).map((method) => ({
    method,
    path: '/platform/storage/{ref}/credentials',
    permission: method === 'GET' ? 'storage_config_read' : 'storage_config_write',
  })),
  {
    method: 'DELETE',
    path: '/platform/storage/{ref}/credentials/{id}',
    permission: 'storage_config_write',
  },
  { method: 'GET', path: '/platform/storage/{ref}/jwks', permission: 'storage_config_read' },
  {
    method: 'POST',
    path: '/platform/storage/{ref}/jwks/url-signing/standby',
    permission: 'storage_config_write',
  },
  {
    method: 'POST',
    path: '/platform/storage/{ref}/jwks/url-signing/standby/{kid}/swap',
    permission: 'storage_config_write',
  },
  { method: 'PUT', path: '/platform/storage/{ref}/jwks/{kid}', permission: 'storage_config_write' },

  {
    method: 'POST',
    path: '/platform/projects/{ref}/functions/logs',
    permission: 'analytics_logs_read',
  },
  { method: 'GET', path: '/v2/projects/{ref}/compute', permission: 'edge_functions_read' },
  { method: 'GET', path: '/v2/projects/{ref}/compute/{name}', permission: 'edge_functions_read' },
  {
    method: 'GET',
    path: '/v2/projects/{ref}/compute/{name}/logs',
    permission: 'analytics_logs_read',
  },
  {
    method: 'POST',
    path: '/v2/projects/{ref}/compute/{name}/uploads',
    permission: 'edge_functions_write',
  },
  {
    method: 'POST',
    path: '/v2/projects/{ref}/compute/{name}/deploy',
    permission: 'edge_functions_write',
  },
  {
    method: 'DELETE',
    path: '/v2/projects/{ref}/compute/{name}',
    permission: 'edge_functions_write',
  },
  {
    method: 'GET',
    path: '/platform/projects/{ref}/functions/stats',
    permission: 'analytics_usage_read',
  },
  { method: 'GET', path: '/platform/projects/{ref}/auth/logs', permission: 'analytics_logs_read' },
  {
    method: 'GET',
    path: '/platform/projects/{ref}/analytics/endpoints/auth.metrics',
    permission: 'analytics_usage_read',
  },
  { method: 'PATCH', path: '/platform/auth/{ref}/config/hooks', permission: 'auth_hooks_write' },
  { method: 'GET', path: '/platform/auth/{ref}/config', permission: 'auth_config_read' },
  { method: 'PATCH', path: '/platform/auth/{ref}/config', permission: 'auth_config_write' },
  { method: 'POST', path: '/platform/auth/{ref}/users', permission: 'auth_users_write' },
  { method: 'PATCH', path: '/platform/auth/{ref}/users/{id}', permission: 'auth_users_write' },
  { method: 'DELETE', path: '/platform/auth/{ref}/users/{id}', permission: 'auth_users_write' },
  {
    method: 'DELETE',
    path: '/platform/auth/{ref}/users/{id}/factors',
    permission: 'auth_users_write',
  },
  ...(['invite', 'recover', 'magiclink', 'otp'] as const).map((path) => ({
    method: 'POST' as const,
    path: `/platform/auth/{ref}/${path}`,
    permission: 'auth_users_write' as const,
  })),
  {
    method: 'POST',
    path: '/platform/auth/{ref}/templates/{template}/reset',
    permission: 'auth_config_write',
  },
  {
    method: 'GET',
    path: '/v1/projects/{ref}/config/auth/third-party-auth',
    permission: 'auth_config_read',
  },
  {
    method: 'POST',
    path: '/v1/projects/{ref}/config/auth/third-party-auth',
    permission: 'auth_config_write',
  },
  {
    method: 'DELETE',
    path: '/v1/projects/{ref}/config/auth/third-party-auth/{id}',
    permission: 'auth_config_write',
  },
  {
    method: 'POST',
    path: '/platform/projects/{ref}/api-keys/temporary',
    permission: 'api_gateway_keys_secret_read',
  },
  { method: 'POST', path: '/platform/database/{ref}/hook-enable', permission: 'database_write' },
  { method: 'POST', path: '/platform/projects/{ref}/api/graphql', permission: 'database_write' },
  {
    method: 'GET',
    path: '/platform/database/{ref}/backups/pitr/status',
    permission: 'backups_read',
  },
  {
    method: 'POST',
    path: '/platform/database/{ref}/backups/pitr/config',
    permission: 'backups_write',
  },
  { method: 'POST', path: '/platform/database/{ref}/backups/pitr', permission: 'backups_write' },
  { method: 'GET', path: '/platform/database/{ref}/backups', permission: 'backups_read' },
  {
    method: 'GET',
    path: '/platform/database/{ref}/backups/downloadable-backups',
    permission: 'backups_read',
  },
  { method: 'POST', path: '/platform/database/{ref}/backups', permission: 'backups_write' },
  { method: 'POST', path: '/platform/database/{ref}/backups/restore', permission: 'backups_write' },
  {
    method: 'POST',
    path: '/platform/database/{ref}/backups/download',
    permission: 'backups_write',
  },
  { method: 'GET', path: '/platform/database/{ref}/clone', permission: 'backups_read' },
  { method: 'GET', path: '/platform/database/{ref}/clone/status', permission: 'backups_read' },
  { method: 'POST', path: '/platform/database/{ref}/clone', permission: 'backups_write' },
  {
    method: 'GET',
    path: '/v1/projects/{ref}/database/migrations',
    permission: 'database_migrations_read',
  },
  {
    method: 'GET',
    path: '/v1/projects/{ref}/database/migrations/{version}',
    permission: 'database_migrations_read',
  },
  {
    method: 'POST',
    path: '/v1/projects/{ref}/database/migrations',
    permission: 'database_migrations_write',
  },
  {
    method: 'GET',
    path: '/platform/organizations/{slug}/high-availability/eligibility',
    permission: 'organization_config_read',
  },
  {
    method: 'GET',
    path: '/platform/projects/{ref}/ha-admin/v1/{resource}',
    permission: 'project_config_read',
  },
  { method: 'GET', path: '/platform/organizations', permission: 'organizations_read' },
  { method: 'POST', path: '/platform/organizations', permission: 'organizations_create' },
  { method: 'GET', path: '/platform/organizations/{slug}', permission: 'organization_admin_read' },
  {
    method: 'PATCH',
    path: '/platform/organizations/{slug}',
    permission: 'organization_admin_write',
  },
  {
    method: 'DELETE',
    path: '/platform/organizations/{slug}',
    permission: 'organization_admin_write',
  },
  { method: 'GET', path: '/platform/organizations/{slug}/members', permission: 'members_read' },
  { method: 'GET', path: '/platform/organizations/{slug}/roles', permission: 'members_read' },
  {
    method: 'GET',
    path: '/platform/organizations/{slug}/members/mfa/enforcement',
    permission: 'organization_config_read',
  },
  {
    method: 'GET',
    path: '/platform/organizations/{slug}/members/invitations',
    permission: 'members_read',
  },
  {
    method: 'POST',
    path: '/platform/organizations/{slug}/members/invitations',
    permission: 'members_write',
  },
  {
    method: 'DELETE',
    path: '/platform/organizations/{slug}/members/invitations/{id}',
    permission: 'members_write',
  },
  {
    method: 'PUT',
    path: '/platform/organizations/{slug}/members/{userId}/roles/{roleId}',
    permission: 'members_write',
  },
  {
    method: 'PATCH',
    path: '/platform/organizations/{slug}/members/{userId}',
    permission: 'members_write',
  },
  {
    method: 'DELETE',
    path: '/platform/organizations/{slug}/members/{userId}',
    permission: 'members_write',
  },
  {
    method: 'DELETE',
    path: '/platform/organizations/{slug}/members/{userId}/roles/{roleId}',
    permission: 'members_write',
  },
  {
    method: 'GET',
    path: '/platform/organizations/{slug}/projects',
    permission: 'organization_projects_read',
  },
  {
    method: 'GET',
    path: '/platform/organizations/{slug}/audit-logs',
    permission: 'audit_logs_read',
  },
  { method: 'GET', path: '/platform/organizations/{slug}/audit', permission: 'audit_logs_read' },
  {
    method: 'GET',
    path: '/platform/organizations/{slug}/analytics/audit-log-drains',
    permission: 'organization_config_read',
  },
  {
    method: 'POST',
    path: '/platform/organizations/{slug}/analytics/audit-log-drains',
    permission: 'organization_config_write',
  },
  {
    method: 'PUT',
    path: '/platform/organizations/{slug}/analytics/audit-log-drains/{token}',
    permission: 'organization_config_write',
  },
  {
    method: 'DELETE',
    path: '/platform/organizations/{slug}/analytics/audit-log-drains/{token}',
    permission: 'organization_config_write',
  },
  {
    method: 'POST',
    path: '/platform/organizations/{slug}/analytics/audit-log-drains/{token}/test',
    permission: 'organization_config_write',
  },
  {
    method: 'GET',
    path: '/v2/organizations/{slug}/webhooks/endpoints',
    permission: 'organization_config_read',
  },
  {
    method: 'POST',
    path: '/v2/organizations/{slug}/webhooks/endpoints',
    permission: 'organization_config_write',
  },
  {
    method: 'GET',
    path: '/v2/organizations/{slug}/webhooks/endpoints/{id}',
    permission: 'organization_config_read',
  },
  {
    method: 'PATCH',
    path: '/v2/organizations/{slug}/webhooks/endpoints/{id}',
    permission: 'organization_config_write',
  },
  {
    method: 'DELETE',
    path: '/v2/organizations/{slug}/webhooks/endpoints/{id}',
    permission: 'organization_config_write',
  },
  {
    method: 'GET',
    path: '/v2/organizations/{slug}/webhooks/endpoints/{id}/deliveries',
    permission: 'organization_config_read',
  },
  {
    method: 'GET',
    path: '/v2/organizations/{slug}/webhooks/deliveries/{id}',
    permission: 'organization_config_read',
  },
  {
    method: 'POST',
    path: '/v2/organizations/{slug}/webhooks/endpoints/{id}/test',
    permission: 'organization_config_write',
  },
  {
    method: 'POST',
    path: '/v2/organizations/{slug}/webhooks/deliveries/{id}/retry',
    permission: 'organization_config_write',
  },
  { method: 'GET', path: '/platform/projects', permission: 'projects_read' },
] as const
export const roleScopes = {
  owner: [
    'billing_read',
    'billing_write',
    'realtime_config_read',
    'edge_functions_read',
    'storage_read',
    'storage_write',
    'storage_config_read',
    'realtime_config_write',
    'edge_functions_write',
    'edge_functions_secrets_read',
    'edge_functions_secrets_write',
    'storage_config_write',
    'auth_hooks_read',
    'auth_hooks_write',
    'database_write',
    'project_config_read',
    'analytics_logs_read',
    'analytics_usage_read',
    'auth_config_read',
    'auth_config_write',
    'auth_users_read',
    'auth_users_write',
    'api_gateway_keys_secret_read',
    'backups_read',
    'backups_write',
    'database_migrations_read',
    'database_migrations_write',
    'organization_config_read',
    'organization_config_write',
    'organization_admin_read',
    'organization_admin_write',
    'members_read',
    'members_write',
    'organization_projects_read',
    'organization_projects_create',
    'audit_logs_read',
  ],
  administrator: [
    'billing_read',
    'realtime_config_read',
    'edge_functions_read',
    'storage_read',
    'storage_write',
    'storage_config_read',
    'realtime_config_write',
    'edge_functions_write',
    'edge_functions_secrets_read',
    'edge_functions_secrets_write',
    'storage_config_write',
    'auth_hooks_read',
    'auth_hooks_write',
    'database_write',
    'project_config_read',
    'analytics_logs_read',
    'analytics_usage_read',
    'auth_config_read',
    'auth_config_write',
    'auth_users_read',
    'auth_users_write',
    'api_gateway_keys_secret_read',
    'backups_read',
    'backups_write',
    'database_migrations_read',
    'database_migrations_write',
    'organization_config_read',
    'organization_admin_read',
    'members_read',
    'members_write',
    'organization_projects_read',
    'organization_projects_create',
  ],
  developer: [
    'realtime_config_read',
    'edge_functions_read',
    'storage_read',
    'storage_write',
    'storage_config_read',
    'database_write',
    'project_config_read',
    'analytics_logs_read',
    'analytics_usage_read',
    'auth_config_read',
    'auth_users_read',
    'backups_read',
    'database_migrations_read',
    'database_migrations_write',
    'organization_config_read',
    'organization_admin_read',
    'members_read',
    'organization_projects_read',
  ],
  readonly: [
    'realtime_config_read',
    'edge_functions_read',
    'storage_read',
    'storage_config_read',
    'project_config_read',
    'analytics_logs_read',
    'analytics_usage_read',
    'auth_config_read',
    'auth_users_read',
    'backups_read',
    'database_migrations_read',
    'organization_config_read',
    'organization_admin_read',
    'members_read',
    'organization_projects_read',
  ],
} as const

export async function enforceToken(c: Context<Env>, grant: TokenGrant) {
  const path = new URL(c.req.url).pathname.replace(/\/$/, '')
  const endpoint = tokenEndpoints.find(
    (e) =>
      e.method === c.req.method &&
      new RegExp('^' + e.path.replace(/\{[^}]+\}/g, '[^/]+') + '$').test(path)
  )
  if (!endpoint || !grant.permissions.includes(endpoint.permission))
    throw new HTTPException(403, { message: 'This token does not permit this operation.' })
  if (grant.projectRefs !== null)
    throw new HTTPException(403, {
      message: 'This operation requires organization or account access.',
    })
  const project = path.match(
    /^\/(?:v1|platform)\/(?:projects|branches|auth|database|pg-meta|storage)\/([a-f0-9]{20})(?:\/|$)/
  )
  if (project) {
    const [row] = await sql<
      { organization_id: string; role: keyof typeof roleScopes }[]
    >`select p.organization_id::text,m.role from openstead.projects p join openstead.memberships m on m.organization_id=p.organization_id where p.ref=${project[1]} and m.user_id=${c.get('account').id} and p.status<>'REMOVED'`
    if (
      !row ||
      (grant.organizationIds !== null && !grant.organizationIds.includes(row.organization_id))
    )
      throw new HTTPException(404, { message: 'Project not found.' })
    if (!(roleScopes[row.role] as readonly string[]).includes(endpoint.permission))
      throw new HTTPException(403, {
        message: 'Your current project role does not permit this operation.',
      })
    return
  }
  const match = path.match(/^\/(?:platform|v2)\/organizations\/([^/]+)/)
  if (match) {
    const [org] = await sql<
      { id: string; role: keyof typeof roleScopes }[]
    >`select o.id::text,m.role from openstead.organizations o join openstead.memberships m on m.organization_id=o.id where o.slug=${decodeURIComponent(match[1])} and m.user_id=${c.get('account').id}`
    if (!org || (grant.organizationIds !== null && !grant.organizationIds.includes(org.id)))
      throw new HTTPException(404, { message: 'Organization not found.' })
    if (!(roleScopes[org.role] as readonly string[]).includes(endpoint.permission))
      throw new HTTPException(403, {
        message: 'Your current organization role does not permit this operation.',
      })
  } else if (endpoint.permission === 'organizations_create' && grant.organizationIds !== null) {
    throw new HTTPException(403, { message: 'Creating organizations requires account access.' })
  }
}

export function permissionMap() {
  const scopes: Record<string, { endpoints: string[]; mcp_tools: string[] }> = {}
  const endpoints: Record<string, string[][]> = {}
  for (const e of tokenEndpoints) {
    const key = e.method + ' ' + e.path
    endpoints[key] = [[e.permission]]
    ;(scopes[e.permission] ??= { endpoints: [], mcp_tools: [] }).endpoints.push(key)
  }
  return { scopes, endpoints, mcp_tools: {} }
}
