import type { StripeAddressElementOptions } from '@stripe/stripe-js'

export function billingAddressAutocomplete(
  apiKey = process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY
): StripeAddressElementOptions['autocomplete'] {
  return apiKey ? { mode: 'google_maps_api', apiKey } : { mode: 'automatic' }
}
