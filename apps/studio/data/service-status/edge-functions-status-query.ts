import { useQuery } from '@tanstack/react-query'

import { serviceStatusKeys } from './keys'
import { getProjectServiceStatus } from './service-status-query'
import type { StudioError } from '@/lib/errors/studio-errors'
import type { UseCustomQueryOptions } from '@/types'

export type EdgeFunctionServiceStatusVariables = {
  projectRef?: string
}

export async function getEdgeFunctionServiceStatus(projectRef?: string, signal?: AbortSignal) {
  const services = await getProjectServiceStatus({ projectRef }, signal)
  return {
    healthy: services.some(
      (service) => String(service.name) === 'functions' && service.status === 'ACTIVE_HEALTHY'
    ),
  }
}

export type EdgeFunctionServiceStatusData = Awaited<ReturnType<typeof getEdgeFunctionServiceStatus>>
export type EdgeFunctionServiceStatusError = StudioError

export const useEdgeFunctionServiceStatusQuery = <TData = EdgeFunctionServiceStatusData>(
  { projectRef }: EdgeFunctionServiceStatusVariables,
  {
    enabled = true,
    ...options
  }: UseCustomQueryOptions<
    EdgeFunctionServiceStatusData,
    EdgeFunctionServiceStatusError,
    TData
  > = {}
) =>
  useQuery<EdgeFunctionServiceStatusData, EdgeFunctionServiceStatusError, TData>({
    queryKey: serviceStatusKeys.edgeFunctions(projectRef),
    queryFn: ({ signal }) => getEdgeFunctionServiceStatus(projectRef, signal),
    enabled: enabled && typeof projectRef !== 'undefined',
    ...options,
  })
