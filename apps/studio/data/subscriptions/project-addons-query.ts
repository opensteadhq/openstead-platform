import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'

import { subscriptionKeys } from './keys'
import { get, handleError } from '@/data/fetchers'
import { IS_PLATFORM } from '@/lib/constants'
import type { StudioError } from '@/lib/errors/studio-errors'
import { arrayOrEmpty } from '@/lib/void'
import type { UseCustomQueryOptions } from '@/types'

const runtimePricing = z.object({
  billing: z
    .object({
      plan: z.enum(['free', 'pro', 'team']),
      database_gb: z.number().positive(),
      database_overage: z.string().nullable(),
      egress_overage: z.string().nullable(),
      log_drain: z.number().int().positive(),
      replica: z.number().int().positive(),
      sms_mfa: z.string(),
    })
    .optional(),
  log_drain_count: z.number().int().nonnegative().optional(),
})

export type ProjectAddonsVariables = {
  projectRef?: string
}

// [Joshen] For any customer facing text - let's use "Add-on" hyphenated
// Will need to address consistency across the dashboard

export async function getProjectAddons(
  { projectRef }: ProjectAddonsVariables,
  signal?: AbortSignal
) {
  if (!projectRef) throw new Error('projectRef is required')

  const { error, data } = await get(`/platform/projects/{ref}/billing/addons`, {
    params: { path: { ref: projectRef } },
    signal,
  })

  if (error) handleError(error)
  return {
    ...data,
    ...runtimePricing.parse(data),
    selected_addons: arrayOrEmpty(data?.selected_addons),
    available_addons: arrayOrEmpty(data?.available_addons),
  }
}

export type ProjectAddonsData = Awaited<ReturnType<typeof getProjectAddons>>
export type ProjectAddonsError = StudioError

export const useProjectAddonsQuery = <TData = ProjectAddonsData>(
  { projectRef }: ProjectAddonsVariables,
  {
    enabled = true,
    ...options
  }: UseCustomQueryOptions<ProjectAddonsData, ProjectAddonsError, TData> = {}
) =>
  useQuery<ProjectAddonsData, ProjectAddonsError, TData>({
    queryKey: subscriptionKeys.addons(projectRef),
    queryFn: ({ signal }) => getProjectAddons({ projectRef }, signal),
    enabled: enabled && IS_PLATFORM && typeof projectRef !== 'undefined',
    staleTime:
      process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true' ? 30_000 : 60 * 60 * 1000,
    ...options,
  })
