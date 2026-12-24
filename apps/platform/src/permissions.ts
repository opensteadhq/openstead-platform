import { roleScopes } from './token-policy.ts'
import { Hono } from 'hono'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'

export const permissionRoutes = new Hono<Env>()
permissionRoutes.use('*', authenticate)
const rolePermissions = roleScopes
permissionRoutes.get('/v2', async (c) => {
  const orgs = await sql<
    { slug: string; role: keyof typeof rolePermissions }[]
  >`select o.slug,m.role from openstead.organizations o join openstead.memberships m on m.organization_id=o.id where m.user_id=${c.get('account').id}`
  const projects = await sql<
    { ref: string; slug: string; role: keyof typeof rolePermissions }[]
  >`select p.ref,o.slug,m.role from openstead.projects p join openstead.organizations o on o.id=p.organization_id join openstead.memberships m on m.organization_id=o.id where m.user_id=${c.get('account').id}`
  const read = [
    'realtime_config_read',
    'edge_functions_read',
    'workers_read',
    'storage_read',
    'storage_config_read',
    'project_admin_read',
    'auth_config_read',
    'auth_signing_keys_read',
    'auth_hooks_read',
    'auth_users_read',
    'database_config_read',
    'database_pooling_config_read',
    'database_ssl_config_read',
    'database_network_restrictions_read',
    'database_network_bans_read',
    'database_read',
    'project_snippets_read',
    'project_snippets_write',
    'api_gateway_keys_read',
    'data_api_config_read',
    'infra_read_replicas_read',
    'analytics_usage_read',
    'analytics_logs_read',
    'analytics_config_read',
    'backups_read',
    'database_migrations_read',
    'branching_development_read',
    'branching_production_read',
  ]
  const write = ['database_write', 'storage_write']
  return c.json({
    organizations: orgs.map((o) => ({
      ...o,
      permissions: rolePermissions[o.role],
      projects: projects
        .filter((p) => p.slug === o.slug)
        .map((p) => ({
          ref: p.ref,
          permissions: [
            ...read,
            ...(p.role === 'readonly' ? [] : write),
            ...(['owner', 'administrator'].includes(p.role)
              ? [
                  'analytics_config_write',
                  'realtime_config_write',
                  'edge_functions_write',
                  'workers_write',
                  'edge_functions_secrets_read',
                  'edge_functions_secrets_write',
                  'storage_config_write',
                  'api_gateway_keys_secret_read',
                  'api_gateway_keys_write',
                  'project_admin_write',
                  'auth_config_write',
                  'auth_signing_keys_write',
                  'auth_hooks_write',
                  'auth_users_write',
                  'backups_write',
                  'infra_add_ons_write',
                  'project_operations_write',
                  'data_api_config_write',
                  'infra_disk_config_write',
                  'database_config_write',
                  'database_pooling_config_write',
                  'database_ssl_config_write',
                  'database_network_restrictions_write',
                  'database_network_bans_write',
                  'branching_development_create',
                  'branching_development_write',
                  'branching_development_delete',
                  'branching_production_create',
                  'branching_production_write',
                  'branching_production_delete',
                ]
              : []),
          ],
        })),
    })),
  })
})
permissionRoutes.get('/', async (c) => {
  const orgs = await sql<
    { slug: string; role: string }[]
  >`select o.slug,m.role from openstead.organizations o join openstead.memberships m on m.organization_id=o.id where m.user_id=${c.get('account').id}`
  return c.json(
    orgs.flatMap((o) => {
      const scope = {
        organization_slug: o.slug,
        condition: null,
        project_refs: [],
      }
      if (o.role === 'owner') return [{ ...scope, actions: ['%'], resources: ['%'] }]
      const read = { ...scope, actions: ['read'], resources: ['%'] }
      if (o.role === 'administrator')
        return [
          read,
          {
            ...scope,
            actions: ['update', 'create', 'delete'],
            resources: ['members', 'billing', 'projects', 'integrations.vercel_connections'],
          },
        ]
      return [read]
    })
  )
})
