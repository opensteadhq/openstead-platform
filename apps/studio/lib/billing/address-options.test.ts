import { describe, expect, it } from 'vitest'

import { billingAddressAutocomplete } from './address-options'

describe('billing address autocomplete', () => {
  it('uses Stripe autocomplete without a Maps credential', () => {
    expect(billingAddressAutocomplete('')).toEqual({ mode: 'automatic' })
  })
  it('uses a configured Maps credential', () => {
    expect(billingAddressAutocomplete('fixture')).toEqual({
      mode: 'google_maps_api',
      apiKey: 'fixture',
    })
  })
})
