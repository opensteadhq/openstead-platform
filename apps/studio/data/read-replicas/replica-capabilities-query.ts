import { queryOptions, useQuery } from '@tanstack/react-query'

import { replicaKeys } from './keys'
import { get, handleError } from '@/data/fetchers'
import { IS_PLATFORM } from '@/lib/constants'
import type { StudioError } from '@/lib/errors/studio-errors'
async function getReplicaCapabilities(projectRef: string | undefined, signal?: AbortSignal) {
  if (!projectRef) throw new Error('Project ref is required')
  const { data, error } = await get('/platform/projects/{ref}/read-replicas/capabilities', {
    params: { path: { ref: projectRef } },
    signal,
  })
  if (error) handleError(error)
  return data
}
export const replicaCapabilitiesQueryOptions = ({ projectRef }: { projectRef?: string }) =>
  queryOptions<Awaited<ReturnType<typeof getReplicaCapabilities>>, StudioError>({
    queryKey: replicaKeys.capabilities(projectRef),
    queryFn: ({ signal }) => getReplicaCapabilities(projectRef, signal),
    enabled:
      IS_PLATFORM && !!projectRef && process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true',
  })
export const useReplicaCapabilitiesQuery = (variables: { projectRef?: string }) =>
  useQuery(replicaCapabilitiesQueryOptions(variables))
