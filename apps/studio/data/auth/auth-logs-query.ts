import type { Filters } from '@/components/interfaces/Settings/Logs/Logs.types'
import { get, handleError } from '@/data/fetchers'

export async function getProjectAuthLogs({
  projectRef,
  id,
  before,
  kind = 'list',
  start,
  end,
  filters = {},
  limit = 100,
  signal,
}: {
  projectRef: string
  id?: string
  before?: string
  kind?: 'list' | 'count' | 'chart' | 'responses' | 'errors'
  start: string
  end: string
  filters?: Filters
  limit?: number
  signal?: AbortSignal
}) {
  const { data, error } = await get('/platform/projects/{ref}/auth/logs', {
    params: {
      path: { ref: projectRef },
      query: {
        id,
        before,
        kind,
        start: new Date(start || Date.now() - 3600000).toISOString(),
        end: new Date(end || Date.now()).toISOString(),
        filters: JSON.stringify(filters),
        limit,
      },
    },
    signal,
  })
  if (error) handleError(error)
  if (!data) throw new Error('Auth logs returned an empty response.')
  return data
}
