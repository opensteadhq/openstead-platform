import { useQuery } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { useMemo } from 'react'
import { z } from 'zod'

import { COOLDOWN_DURATION } from './disk-attributes-update-mutation'
import { configKeys } from './keys'
import { get, handleError } from '@/data/fetchers'
import { useProjectDetailQuery } from '@/data/projects/project-detail-query'
import type { StudioError } from '@/lib/errors/studio-errors'
import type { UseCustomQueryOptions } from '@/types'

export type DiskAttributesVariables = {
  projectRef?: string
}

export async function getDiskAttributes(
  { projectRef }: DiskAttributesVariables,
  signal?: AbortSignal
) {
  if (!projectRef) throw new Error('Project ref is required')

  const { data, error } = await get(`/platform/projects/{ref}/disk`, {
    params: { path: { ref: projectRef } },
    signal,
  })

  if (error) handleError(error)
  return {
    ...data,
    runtime:
      process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true'
        ? z
            .object({
              capabilities: z.object({
                min_size_gb: z.number().int().positive(),
                max_size_gb: z.number().int().positive(),
              }),
              operation: z
                .object({
                  id: z.string(),
                  status: z.enum(['pending', 'succeeded', 'failed']),
                  target_size: z.number(),
                  error: z.string().nullable(),
                })
                .nullable(),
            })
            .parse(data)
        : undefined,
  }
}

export type DiskAttributesData = Awaited<ReturnType<typeof getDiskAttributes>>
export type DiskAttributesError = StudioError

export const useDiskAttributesQuery = <TData = DiskAttributesData>(
  { projectRef }: DiskAttributesVariables,
  {
    enabled = true,
    ...options
  }: UseCustomQueryOptions<DiskAttributesData, DiskAttributesError, TData> = {}
) => {
  const isOpenstead = process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true'
  const { data: project } = useProjectDetailQuery(
    { ref: projectRef },
    { enabled: isOpenstead && enabled }
  )
  return useQuery<DiskAttributesData, DiskAttributesError, TData>({
    queryKey: configKeys.diskAttributes(projectRef),
    queryFn: ({ signal }) => getDiskAttributes({ projectRef }, signal),
    enabled:
      enabled &&
      typeof projectRef !== 'undefined' &&
      (!isOpenstead || project?.disk_resize_available === true),
    ...options,
  })
}

export const useRemainingDurationForDiskAttributeUpdate = ({
  projectRef,
  enabled = true,
}: {
  projectRef?: string
  enabled?: boolean
}) => {
  const {
    data,
    isPending: isLoading,
    isError,
    isSuccess,
    error,
  } = useDiskAttributesQuery({ projectRef }, { enabled })

  const lastModifiedAtString = dayjs(data?.last_modified_at ?? '').utc()
  const secondsFromNow = Math.max(
    0,
    dayjs().utc().diff(dayjs(lastModifiedAtString).utc(), 'second')
  )

  const remainingDuration = useMemo(() => {
    return lastModifiedAtString === undefined || COOLDOWN_DURATION - secondsFromNow < 0
      ? 0
      : COOLDOWN_DURATION - secondsFromNow
  }, [lastModifiedAtString, secondsFromNow])

  if (data?.last_modified_at === undefined)
    return {
      remainingDuration: 0,
      isWithinCooldownWindow: false,
      isLoading,
      isError,
      error,
      isSuccess,
    }

  return {
    remainingDuration,
    isWithinCooldownWindow: remainingDuration > 0,
    isLoading,
    isError,
    error,
    isSuccess,
  }
}
