import { useQuery } from '@tanstack/react-query'
import { IS_PLATFORM } from 'common'
import { createMarketplaceClient, type MarketplaceListing } from 'common/marketplace-client'
import { z } from 'zod'

import { marketplaceIntegrationsKeys } from './keys'
import { getOpensteadMarketplace, marketplaceListingSchema } from './openstead-marketplace'
import { handleError } from '@/data/fetchers'
import type { StudioError } from '@/lib/errors/studio-errors'
import type { UseCustomQueryOptions } from '@/types'

export type MarketplaceIntegration = MarketplaceListing

export async function getMarketplaceIntegrations(signal?: AbortSignal) {
  if (process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true')
    return getOpensteadMarketplace('listings', z.array(marketplaceListingSchema), signal)
  const marketplaceClient = createMarketplaceClient()
  let query = marketplaceClient
    .from('marketplace_listings')
    .select('*')
    .not('published_in_marketplace_at', 'is', null)
  if (signal) query = query.abortSignal(signal)
  const { data, error } = await query

  if (error) handleError(error)
  return data ?? []
}

export type MarketplaceIntegrationsData = Awaited<ReturnType<typeof getMarketplaceIntegrations>>
export type MarketplaceIntegrationsError = StudioError

export const useMarketplaceIntegrationsQuery = <TData = MarketplaceIntegrationsData>({
  enabled = true,
  ...options
}: UseCustomQueryOptions<MarketplaceIntegrationsData, MarketplaceIntegrationsError, TData> = {}) =>
  useQuery<MarketplaceIntegrationsData, MarketplaceIntegrationsError, TData>({
    queryKey: marketplaceIntegrationsKeys.list(),
    queryFn: ({ signal }) => getMarketplaceIntegrations(signal),
    enabled: enabled && IS_PLATFORM,
    ...options,
  })
