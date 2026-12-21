import { queryOptions, useQuery } from '@tanstack/react-query'

import { get, handleError } from '@/data/fetchers'
import type { StudioError } from '@/lib/errors/studio-errors'
async function getHaEligibility(slug: string | undefined, signal?: AbortSignal) {
  if (!slug) throw Error('Organization is required')
  const { data, error } = await get(
    '/platform/organizations/{slug}/high-availability/eligibility',
    {
      params: { path: { slug } },
      signal,
    }
  )
  if (error) handleError(error)
  return data
}
export const useHaEligibilityQuery = (slug?: string) =>
  useQuery(
    queryOptions<Awaited<ReturnType<typeof getHaEligibility>>, StudioError>({
      queryKey: ['organizations', slug, 'ha-eligibility'],
      queryFn: ({ signal }) => getHaEligibility(slug, signal),
      enabled: !!slug && process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true',
      staleTime: 30000,
    })
  )
