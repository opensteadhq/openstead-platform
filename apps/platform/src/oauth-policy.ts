import { z } from 'zod'
import { config } from './config.ts'

export const oauthScopes = z.enum([
  'analytics:read',
  'analytics:write',
  'analytics_config:read',
  'analytics_config:write',
  'auth:read',
  'auth:write',
  'database:read',
  'database:write',
  'domains:read',
  'domains:write',
  'edge_functions:read',
  'edge_functions:write',
  'environment:read',
  'environment:write',
  'organizations:read',
  'organizations:write',
  'projects:read',
  'projects:write',
  'rest:read',
  'rest:write',
  'secrets:read',
  'secrets:write',
  'storage:read',
  'storage:write',
])
export type OAuthScope = z.infer<typeof oauthScopes>

export function oauthPermissions(scopes: readonly string[]) {
  const permissions = new Set<string>()
  if (scopes.includes('organizations:read')) {
    for (const permission of [
      'organizations_read',
      'organization_admin_read',
      'organization_config_read',
      'members_read',
    ])
      permissions.add(permission)
  }
  if (scopes.includes('organizations:write')) {
    for (const permission of ['organization_admin_write', 'members_write'])
      permissions.add(permission)
  }
  if (scopes.includes('projects:read')) {
    permissions.add('organization_projects_read')
    permissions.add('projects_read')
  }
  if (scopes.includes('auth:read')) {
    permissions.add('auth_config_read')
    permissions.add('auth_users_read')
  }
  if (scopes.includes('auth:write')) {
    permissions.add('auth_config_write')
    permissions.add('auth_users_write')
  }
  if (scopes.includes('secrets:read')) permissions.add('api_gateway_keys_secret_read')
  return [...permissions]
}

export const appUrl = z
  .string()
  .max(2048)
  .url()
  .refine((value) => {
    const url = new URL(value)
    const isLocal =
      config.NODE_ENV !== 'production' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    return (
      !url.username &&
      !url.password &&
      !url.hash &&
      (url.protocol === 'https:' || (isLocal && url.protocol === 'http:'))
    )
  }, 'Use an HTTPS URL, or a localhost HTTP URL during local development.')

export const appBody = z
  .object({
    name: z.string().trim().min(1).max(80),
    website: appUrl,
    icon: z
      .string()
      .max(45000)
      .regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/)
      .optional(),
    scopes: z
      .array(oauthScopes)
      .min(1)
      .max(24)
      .transform((values) => [...new Set(values)]),
    redirect_uris: z
      .array(appUrl)
      .min(1)
      .max(10)
      .transform((values) => [...new Set(values)]),
    grant_kind: z.literal('organization_bound').optional(),
    project_scoping_mode: z.literal(false).optional(),
    allow_partial_grants: z.literal(false).optional(),
  })
  .strict()
