import { useQuery } from '@tanstack/react-query'
import { z } from 'zod'

import { get, handleError } from '@/data/fetchers'
export const sqlHistoryKeys = {
  list: (projectRef?: string) => ['projects', projectRef, 'sql-history'] as const,
}
const historySchema = z.array(
  z.object({
    id: z.string(),
    query: z.string(),
    status: z.string(),
    duration_ms: z.number(),
    inserted_at: z.string(),
  })
)
async function getSqlHistory(projectRef: string, signal?: AbortSignal) {
  const { data, error } = await get('/platform/projects/{ref}/content', {
    params: { path: { ref: projectRef }, query: { type: 'sql', key: 'sql-history' } },
    signal,
  })
  if (error) handleError(error)
  return historySchema.parse(data.data)
}
export const useSqlHistoryQuery = (projectRef: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: sqlHistoryKeys.list(projectRef),
    queryFn: ({ signal }) => getSqlHistory(projectRef!, signal),
    enabled: enabled && !!projectRef,
  })
