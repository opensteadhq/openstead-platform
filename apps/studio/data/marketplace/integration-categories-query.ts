import { useQuery } from '@tanstack/react-query'
import { createMarketplaceClient } from 'common/marketplace-client'
import { z } from 'zod'

import { marketplaceIntegrationsKeys } from './keys'
import { getOpensteadMarketplace, marketplaceCategorySchema } from './openstead-marketplace'
import { handleError } from '@/data/fetchers'
import type { StudioError } from '@/lib/errors/studio-errors'
import type { UseCustomQueryOptions } from '@/types'

export async function getMarketplaceCategories(signal?: AbortSignal) {
  if (process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true')
    return getOpensteadMarketplace('categories', z.array(marketplaceCategorySchema), signal)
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
