import { replicationLagSql } from '@supabase/pg-meta'
import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'

import { replicaKeys } from './keys'
import { get, handleError, unguarded } from '@/data/fetchers'
import { executeSql } from '@/data/sql/execute-sql-mutation'
import type { StudioError } from '@/lib/errors/studio-errors'
import { UseCustomQueryOptions } from '@/types'

export type ReplicationLagVariables = {
  id: string
  projectRef?: string
  connectionString?: string | null
}

export async function getReplicationLag(
  { projectRef, connectionString, id }: ReplicationLagVariables,
  signal?: AbortSignal
) {
  if (process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true') {
    if (!projectRef || !id) throw new Error('Project and replica are required')
    const { data, error } = await get('/platform/projects/{ref}/databases/{identifier}/lag', {
      params: { path: { ref: projectRef, identifier: id } },
      signal,
    })
    if (error) handleError(error)
    return z.object({ seconds: z.number().nonnegative().nullable() }).parse(data).seconds
  }
  const sql = replicationLagSql()

  const { result } = await executeSql(
    {
      projectRef,
      connectionString,
      sqlOrigin: 'studio',
      queryName: 'replica-lag',
      sql,
      queryKey: ['replica-lag', id],
      grant: unguarded.migrating,
    },
    signal
  )

  return Number((result[0] ?? null)?.physical_replica_lag_second ?? 0)
}

export type ReplicationLagData = Awaited<ReturnType<typeof getReplicationLag>>
export type ReplicationLagError = StudioError

export const useReplicationLagQuery = <TData = ReplicationLagData>(
  { projectRef, connectionString, id }: ReplicationLagVariables,
  {
    enabled = true,
    ...options
  }: UseCustomQueryOptions<ReplicationLagData, ReplicationLagError, TData> = {}
) =>
  useQuery<ReplicationLagData, ReplicationLagError, TData>({
    queryKey: replicaKeys.replicaLag(projectRef, id),
    queryFn: ({ signal }) => getReplicationLag({ projectRef, connectionString, id }, signal),
    enabled: enabled && typeof projectRef !== 'undefined' && typeof id !== 'undefined',
    ...options,
  })
