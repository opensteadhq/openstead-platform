import { queryOptions, useQuery } from '@tanstack/react-query'

import { databaseKeys } from './keys'
import { get, handleError, unguarded } from '@/data/fetchers'
import type { StudioError } from '@/lib/errors/studio-errors'
export type MigrationVariables = { projectRef?: string; version?: string }
async function getMigration({ projectRef, version }: MigrationVariables, signal?: AbortSignal) {
  if (!projectRef || !version) throw Error('Project and migration version are required')
  const { data, error } = await get('/v1/projects/{ref}/database/migrations/{version}', {
    params: { path: { ref: projectRef, version } },
    signal,
    grant: unguarded.migrating,
  })
  if (error) handleError(error)
  return data
}
export const migrationQueryOptions = (
  variables: MigrationVariables,
  { enabled = false }: { enabled?: boolean } = {}
) =>
  queryOptions<Awaited<ReturnType<typeof getMigration>>, StudioError>({
    queryKey: databaseKeys.migration(variables.projectRef, variables.version),
    queryFn: ({ signal }) => getMigration(variables, signal),
    enabled:
      enabled &&
      !!variables.projectRef &&
      !!variables.version &&
      process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true',
  })
export const useMigrationQuery = (
  variables: MigrationVariables,
  options: { enabled?: boolean } = {}
) => useQuery(migrationQueryOptions(variables, options))
