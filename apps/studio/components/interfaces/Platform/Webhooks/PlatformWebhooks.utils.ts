import type { WebhookDelivery, WebhookEndpoint } from './PlatformWebhooks.types'

export const generateSigningSecret = () => {
  const cryptoApi = globalThis.crypto
  if (!cryptoApi?.getRandomValues) throw new Error('Web Crypto API is not available')
  const bytes = cryptoApi.getRandomValues(new Uint8Array(32))
  return `whsec_${btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))}`
}

export const getWebhookEndpointDisplayName = (
  endpoint: Pick<WebhookEndpoint, 'url' | 'eventTypes'>
) => {
  const eventTypesLabel = endpoint.eventTypes.includes('*')
    ? 'all events'
    : endpoint.eventTypes.join(', ')
  return `${endpoint.url} (${eventTypesLabel})`
}

export const getTestWebhookEventType = (
  subscribedEventTypes: string[],
  fallbackEventTypes: string[]
) => subscribedEventTypes.find((eventType) => eventType !== '*') ?? fallbackEventTypes[0]

export const isTestDelivery = (delivery: Pick<WebhookDelivery, 'eventPayload'>) =>
  delivery.eventPayload.is_test === true

const normalizeSearch = (value: string) => value.trim().toLowerCase()

export const filterWebhookEndpoints = (endpoints: WebhookEndpoint[], search: string) => {
  const normalizedSearch = normalizeSearch(search)
  if (normalizedSearch.length === 0) return endpoints

  return endpoints.filter((endpoint) => {
    const haystack =
      `${getWebhookEndpointDisplayName(endpoint)} ${endpoint.url} ${endpoint.description}`.toLowerCase()
    return haystack.includes(normalizedSearch)
  })
}
