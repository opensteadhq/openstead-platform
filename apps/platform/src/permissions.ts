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
  return c.json({
    organizations: orgs.map((o) => ({ ...o, permissions: rolePermissions[o.role], projects: [] })),
  })
})
permissionRoutes.get('/', async (c) => {
  const orgs = await sql<
    { slug: string; role: string }[]
  >`select o.slug,m.role from openstead.organizations o join openstead.memberships m on m.organization_id=o.id where m.user_id=${c.get('account').id}`
  return c.json(
    orgs.flatMap((o) => {
      const scope = { organization_slug: o.slug, condition: null, project_refs: [] }
      if (o.role === 'owner') return [{ ...scope, actions: ['%'], resources: ['%'] }]
      const read = { ...scope, actions: ['read'], resources: ['%'] }
      if (o.role === 'administrator')
        return [
          read,
          {
            ...scope,
            actions: ['update', 'create', 'delete'],
            resources: ['members', 'billing', 'projects'],
          },
        ]
      return [read]
    })
  )
})
