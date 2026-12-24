import { z } from 'zod'

import { readResponseError, classifyResponseError } from '@/data/error-classification'
import { constructHeaders, fetchHandler, handleError } from '@/data/fetchers'
import { API_URL } from '@/lib/constants'
export const marketplaceCategorySchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  description: z.string(),
})
export const marketplaceListingSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  description: z.string(),
  content: z.string(),
  website_url: z.string(),
  documentation_url: z.string(),
  listing_logo: z.string(),
  built_by: z.string(),
  categories: z.array(marketplaceCategorySchema),
  featured: z.boolean(),
  edge_function_secret_name: z.string().nullable(),
  images: z.array(z.string()).nullable(),
  installation_identification_method: z
    .enum([
      'secret_key_prefix',
      'edge_function_secret_name',
      'integration_status',
      'oauth_authorization',
    ])
    .nullable(),
  installation_url: z.string().nullable(),
  installation_url_type: z.enum(['get', 'post']).nullable(),
  oauth_app_id: z.string().nullable(),
  partner_id: z.string().nullable(),
  partner_logo: z.string().nullable(),
  partner_name: z.string(),
  partner_slug: z.string().nullable(),
  published_in_marketplace_at: z.string().nullable(),
  review_status: z.enum(['draft', 'pending', 'approved', 'rejected', 'preview']).nullable(),
  secret_key_prefix: z.string().nullable(),
  youtube_id: z.string().nullable(),
})
export async function getOpensteadMarketplace<T>(
  resource: 'listings' | 'categories',
  schema: z.ZodType<T>,
  signal?: AbortSignal
) {
  const endpoint = '/platform/marketplace/' + resource
  const response = await fetchHandler(`${API_URL.replace('/platform', '')}${endpoint}`, {
    headers: await constructHeaders(),
    signal,
  })
  if (!response.ok)
    handleError(
      classifyResponseError(
        readResponseError({
          status: response.status,
          headers: response.headers,
          text: await response.text(),
          endpoint,
          method: 'GET',
        })
      )
    )
  return schema.parse(await response.json())
}
