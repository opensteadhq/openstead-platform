import { z } from 'zod'

import type { QuerySearchParamsType } from '@/components/interfaces/UnifiedLogs/UnifiedLogs.types'
import { post, handleError } from '@/data/fetchers'
export const getScopedFunctionId = (search: QuerySearchParamsType) =>
  search.scope?.filters.find((filter) => filter.column === 'function_id' && filter.operator === '=')
    ?.value
export const isNativeEdgeLogSearch = (search: QuerySearchParamsType) =>
  process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true' &&
  (Boolean(getScopedFunctionId(search)) ||
    Boolean(
      search.filter?.some((filter) =>
        /^log_type:(eq|in):(postgres|postgrest|storage|realtime|supavisor)$/.test(filter)
      )
    ))
const filterSchema = z.object({
  column: z.enum(['level', 'log_type', 'method', 'status', 'pathname', 'event_message']),
  operator: z.enum(['eq', 'in', 'neq', 'ilike', 'not.ilike']),
  value: z.string(),
})
export async function getEdgeRuntimeLogs({
  projectRef,
  search,
  start,
  end,
  kind = 'list',
  limit = 50,
  id,
  before,
  signal,
}: {
  projectRef: string
  search: QuerySearchParamsType
  start: string
  end: string
  kind?: 'list' | 'facets' | 'inspect' | 'stats' | 'chart'
  limit?: number
  id?: string
  before?: { id: string; timestamp: number }
  signal?: AbortSignal
}) {
  const functionId = getScopedFunctionId(search)
  const serviceLogs =
    !functionId &&
    Boolean(
      search.filter?.some((filter) =>
        /^log_type:(eq|in):(postgres|postgrest|storage|realtime|supavisor)$/.test(filter)
      )
    )
  if (!functionId && !id && !serviceLogs)
    throw new Error('Select a supported service to view its logs.')
  const filters = (search.filter ?? []).map((raw) => {
    const [column, operator, ...value] = raw.split(':')
    return filterSchema.parse({ column, operator, value: value.join(':') })
  })
  const { data, error } = await post(
    serviceLogs
      ? '/platform/projects/{ref}/runtime/logs'
      : '/platform/projects/{ref}/functions/logs',
    {
      params: { path: { ref: projectRef } },
      body: {
        ...(serviceLogs ? {} : { function_id: functionId }),
        start,
        end,
        kind,
        limit,
        id,
        before,
        filters,
      },
      signal,
    }
  )
  if (error) handleError(error)
  if (!data) throw new Error('Function logs returned an empty response.')
  return data
}
