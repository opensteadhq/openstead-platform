import { useQuery } from '@tanstack/react-query'
import { createMarketplaceClient } from 'common/marketplace-client'

import { marketplaceIntegrationsKeys } from './keys'
import { handleError } from '@/data/fetchers'
import type { StudioError } from '@/lib/errors/studio-errors'
import type { UseCustomQueryOptions } from '@/types'

export async function getMarketplaceCategories(signal?: AbortSignal) {
  // Openstead exposes native integrations; no partner marketplace is configured yet.
  if (process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true') return []
  const marketplaceClient = createMarketplaceClient()
  let query = marketplaceClient.from('categories').select('*')
  if (signal) query = query.abortSignal(signal)
  const { data, error } = await query

  if (error) handleError(error)
  return data ?? []
}

export type MarketplaceCategoriesData = Awaited<ReturnType<typeof getMarketplaceCategories>>
export type MarketplaceCategoriesError = StudioError

export const useMarketplaceCategoriesQuery = <TData = MarketplaceCategoriesData>({
  enabled = true,
  ...options
}: UseCustomQueryOptions<MarketplaceCategoriesData, MarketplaceCategoriesError, TData> = {}) =>
  useQuery<MarketplaceCategoriesData, MarketplaceCategoriesError, TData>({
    queryKey: marketplaceIntegrationsKeys.categories(),
    queryFn: ({ signal }) => getMarketplaceCategories(signal),
    enabled,
    ...options,
  })
