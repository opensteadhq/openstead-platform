import { useQuery } from '@tanstack/react-query'

import { isNativeEdgeLogSearch, getEdgeRuntimeLogs } from './edge-runtime-logs'
import { executeAnalyticsSql } from './execute-analytics-sql'
import { logsKeys } from './keys'
import { logsAllEndpointUrl, pickLogsQueryBuilder } from './logs-endpoint'
import {
  getUnifiedLogsISOStartEnd,
  UNIFIED_LOGS_QUERY_OPTIONS,
  UnifiedLogsVariables,
  useUnifiedLogsBackend,
} from './unified-logs-infinite-query'
import { getLogsCountQuery } from '@/components/interfaces/UnifiedLogs/UnifiedLogs.queries'
import { getLogsCountQuery as getLogsCountQueryBq } from '@/components/interfaces/UnifiedLogs/UnifiedLogs.queries.bq'
import { FacetMetadataSchema } from '@/components/interfaces/UnifiedLogs/UnifiedLogs.schema'
import { handleError } from '@/data/fetchers'
import type { StudioError } from '@/lib/errors/studio-errors'
import { UseCustomQueryOptions } from '@/types'

// Trimmed client-side because the OTEL endpoint rejects LIMIT BY, so the count
// query can't cap rows per facet in SQL.
const MAX_FACET_ROWS = 20

export async function getUnifiedLogsCount(
  { projectRef, search, useOtel = false }: UnifiedLogsVariables & { useOtel?: boolean },
  signal?: AbortSignal
) {
  if (typeof projectRef === 'undefined') {
    throw new Error('projectRef is required for getUnifiedLogsCount')
  }

  const { isoTimestampStart, isoTimestampEnd } = getUnifiedLogsISOStartEnd(search)

  const endpoint = logsAllEndpointUrl(useOtel)
  const data = isNativeEdgeLogSearch(search)
    ? await getEdgeRuntimeLogs({
        projectRef,
        search,
        start: isoTimestampStart,
        end: isoTimestampEnd,
        kind: 'facets',
        signal,
      })
    : await executeAnalyticsSql({
        projectRef,
        endpoint,
        sql: pickLogsQueryBuilder(useOtel, getLogsCountQuery, getLogsCountQueryBq)(search),
        iso_timestamp_start: isoTimestampStart,
        iso_timestamp_end: isoTimestampEnd,
        signal,
      })

  if (data.error) handleError(typeof data.error === 'string' ? new Error(data.error) : data.error)

  const facets: Record<string, FacetMetadataSchema> = {}
  const countsByFacet: Record<string, Map<string, number>> = {}
  let totalRowCount = 0

  if (data?.result) {
    data.result.forEach((row: any) => {
      const facet = row.facet
      const value = row.value
      const count = Number(row.count || 0)

      if (facet === 'total' && value === 'all') {
        totalRowCount = count
      }

      if (!countsByFacet[facet]) {
        countsByFacet[facet] = new Map()
      }

      countsByFacet[facet].set(value, count)
    })
  }

  Object.entries(countsByFacet).forEach(([facet, countsMap]) => {
    if (facet === 'total') return

    const rows = Array.from(countsMap.entries())
      .map(([value, count]) => ({ value, total: count }))
      .sort((a, b) => b.total - a.total)
      .slice(0, MAX_FACET_ROWS)

    const facetTotal = rows.reduce((sum, row) => sum + row.total, 0)

    facets[facet] = {
      total: facetTotal,
      rows,
    }
  })

  return { totalRowCount, facets }
}

export type UnifiedLogsCountData = Awaited<ReturnType<typeof getUnifiedLogsCount>>
export type UnifiedLogsCountError = StudioError

export const useUnifiedLogsCountQuery = <TData = UnifiedLogsCountData>(
  { projectRef, search }: UnifiedLogsVariables,
  {
    enabled = true,
    ...options
  }: UseCustomQueryOptions<UnifiedLogsCountData, UnifiedLogsCountError, TData> = {}
) => {
  const useOtel = useUnifiedLogsBackend(search)
  return useQuery<UnifiedLogsCountData, UnifiedLogsCountError, TData>({
    queryKey: [...logsKeys.unifiedLogsCount(projectRef, search), { otel: useOtel }],
    queryFn: ({ signal }) => getUnifiedLogsCount({ projectRef, search, useOtel }, signal),
    enabled: enabled && typeof projectRef !== 'undefined',
    ...UNIFIED_LOGS_QUERY_OPTIONS,
    ...options,
  })
}
