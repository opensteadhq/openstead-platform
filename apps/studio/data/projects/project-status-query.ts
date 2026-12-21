import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'

import { projectKeys } from './keys'
import { get, handleError } from '@/data/fetchers'
import type { StudioError } from '@/lib/errors/studio-errors'
import type { UseCustomQueryOptions } from '@/types'

export type ProjectStatusVariables = {
  projectRef?: string
}

export async function getProjectStatus(
  { projectRef }: ProjectStatusVariables,
  signal?: AbortSignal
) {
  if (!projectRef) throw new Error('Project ref is required')

  const { data, error } = await get(`/platform/projects/{ref}/status`, {
    params: { path: { ref: projectRef } },
    signal,
  })

  if (error) handleError(error)
  return z
    .object({
      status: z.string(),
      compute_size: z.string().optional(),
      error: z.string().nullable().optional(),
      compute_operation: z
        .object({
          id: z.string(),
          status: z.enum(['pending', 'succeeded', 'failed']),
          target_size: z.string(),
          error: z.string().nullable(),
        })
        .nullable()
        .optional(),
    })
    .passthrough()
    .parse(data)
}

export type ProjectStatusData = Awaited<ReturnType<typeof getProjectStatus>>
export type ProjectStatusError = StudioError

export const useProjectStatusQuery = <TData = ProjectStatusData>(
  { projectRef }: ProjectStatusVariables,
  {
    enabled = true,
    ...options
  }: UseCustomQueryOptions<ProjectStatusData, ProjectStatusError, TData> = {}
) =>
  useQuery<ProjectStatusData, ProjectStatusError, TData>({
    queryKey: projectKeys.status(projectRef),
    queryFn: ({ signal }) => getProjectStatus({ projectRef }, signal),
    enabled: enabled && typeof projectRef !== 'undefined',
    ...options,
  })
