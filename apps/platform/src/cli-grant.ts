import { HTTPException } from 'hono/http-exception'
import { roleScopes } from './token-policy.ts'

export const options = ['functions', 'migrations', 'secrets'] as const
export function cliPermissions(role: keyof typeof roleScopes, requested: readonly string[]) {
  const permissions = ['database_migrations_read', 'edge_functions_read']
  if (requested.includes('functions')) permissions.push('edge_functions_write')
  if (requested.includes('migrations')) permissions.push('database_migrations_write')
  if (requested.includes('secrets'))
    permissions.push('edge_functions_secrets_read', 'edge_functions_secrets_write')
  if (permissions.some(p => !(roleScopes[role] as readonly string[]).includes(p)))
    throw new HTTPException(403, { message: 'Your organization role does not allow all requested permissions. Choose fewer permissions.' })
  return permissions
}
