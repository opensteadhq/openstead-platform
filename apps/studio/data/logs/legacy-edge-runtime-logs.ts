import { getEdgeRuntimeLogs } from './edge-runtime-logs'
import { getEdgeFunctionLogsScope } from '@/components/interfaces/Functions/EdgeFunctionOverview/EdgeFunctionOverview.utils'
import type { Filters } from '@/components/interfaces/Settings/Logs/Logs.types'
import { createUnifiedLogsSearch } from '@/components/interfaces/UnifiedLogs/UnifiedLogs.utils'
import { getEdgeFunction } from '@/data/edge-functions/edge-function-query'
export async function getLegacyEdgeRuntimeLogs({
  projectRef,
  kind = 'list',
  start,
  end,
  filters = {},
  before,
  id,
  table,
  limit = 100,
  signal,
}: {
  projectRef: string
  kind?: 'list' | 'count' | 'chart'
  start: string
  end: string
  filters?: Filters
  before?: string
  id?: string
  table?: string
  limit?: number
  signal?: AbortSignal
}) {
  let functionId =
    typeof filters['metadata.function_id'] === 'string'
      ? filters['metadata.function_id']
      : undefined
  if (!functionId && typeof filters['request.pathname'] === 'string') {
    const slug = filters['request.pathname'].split('/functions/v1/')[1]?.split('/')[0]
    if (slug) functionId = (await getEdgeFunction({ projectRef, slug }, signal))?.id
  }
  const filter: string[] = []
  if (table === 'function_logs') filter.push('log_type:eq:edge function runtime')
  if (table === 'function_edge_logs') filter.push('log_type:eq:edge function')
  if (typeof filters.search_query === 'string' && filters.search_query)
    filter.push('event_message:ilike:' + filters.search_query)
  const search = createUnifiedLogsSearch(
    { filter },
    functionId ? getEdgeFunctionLogsScope(functionId) : undefined
  )
  const cursor = before ? /^(\d+):([a-f0-9-]{1,64})$/.exec(before) : null
  const data = await getEdgeRuntimeLogs({
    projectRef,
    search,
    kind: id ? 'inspect' : kind === 'count' ? 'facets' : kind === 'chart' ? 'chart' : 'list',
    start: new Date(start || Date.now() - 3600000).toISOString(),
    end: new Date(!cursor && before ? before : end || Date.now()).toISOString(),
    id,
    limit,
    before: cursor ? { timestamp: Number(cursor[1]), id: cursor[2] } : undefined,
    signal,
  })
  if (kind === 'count')
    return {
      result: [{ count: Number(data.result.find((row) => row.facet === 'total')?.count ?? 0) }],
    }
  if (kind === 'chart')
    return {
      result: data.result.map((row) => ({
        timestamp: row.time_bucket,
        ok_count: row.success,
        warning_count: row.warning,
        error_count: row.error,
      })),
    }
  return {
    result: data.result.map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      event_message: row.event_message,
      metadata: [
        {
          ...(typeof row.metadata === 'object' && row.metadata ? row.metadata : {}),
          level: row.level,
          request: [{ method: row.method, pathname: row.pathname }],
          response: [{ status_code: row.status }],
        },
      ],
    })),
  }
}
