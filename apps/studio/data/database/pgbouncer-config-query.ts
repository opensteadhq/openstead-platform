import { useQuery } from '@tanstack/react-query'

import { databaseKeys } from './keys'
import { get, handleError } from '@/data/fetchers'
import { IS_PLATFORM } from '@/lib/constants'
import type { StudioError } from '@/lib/errors/studio-errors'
import type { UseCustomQueryOptions } from '@/types'

export type PgbouncerConfigVariables = {
  projectRef?: string
}

export async function getPgbouncerConfig(
  { projectRef }: PgbouncerConfigVariables,
  signal?: AbortSignal
) {
  if (!projectRef) throw new Error('projectRef is required')

  const { data, error } = await get('/platform/projects/{ref}/config/pgbouncer', {
    params: { path: { ref: projectRef } },
    signal,
  })
  if (error) handleError(error)
  if (!data) return data
  const sessionPort =
    'session_port' in data && typeof data.session_port === 'number' ? data.session_port : undefined
  return { ...data, session_port: sessionPort }
}

export type PgbouncerConfigData = Awaited<ReturnType<typeof getPgbouncerConfig>>
export type PgbouncerConfigError = StudioError

export const usePgbouncerConfigQuery = <TData = PgbouncerConfigData>(
  { projectRef }: PgbouncerConfigVariables,
  {
    enabled = true,
    ...options
  }: UseCustomQueryOptions<PgbouncerConfigData, PgbouncerConfigError, TData> = {}
) =>
  useQuery<PgbouncerConfigData, PgbouncerConfigError, TData>({
    queryKey: databaseKeys.pgbouncerConfig(projectRef),
    queryFn: ({ signal }) => getPgbouncerConfig({ projectRef }, signal),
    enabled: enabled && typeof projectRef !== 'undefined' && IS_PLATFORM,
    ...options,
  })
