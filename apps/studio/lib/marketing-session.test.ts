import { describe, expect, it } from 'vitest'

import { MARKETING_SESSION_COOKIE, marketingSessionResponse } from './marketing-session'

const endpoint = 'https://app.openstead.tech/api/identity/session'

describe('marketing session hint', () => {
  it.each([
    ['1', true],
    ['0', false],
    ['', null],
    ['invalid', null],
  ] as const)(
    'returns a UI-only session hint for cookie value %s',
    async (value, authenticated) => {
      const response = marketingSessionResponse(
        new Request(endpoint, {
          headers: {
            origin: 'https://openstead.tech',
            cookie: `${MARKETING_SESSION_COOKIE}=${value}`,
          },
        })
      )
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://openstead.tech')
      expect(response.headers.get('Access-Control-Allow-Credentials')).toBe('true')
      expect(response.headers.get('Cache-Control')).toContain('no-store')
      expect(await response.json()).toEqual({ authenticated })
    }
  )

  it('does not allow unrelated origins to read the hint', () => {
    const response = marketingSessionResponse(
      new Request(endpoint, {
        headers: { origin: 'https://example.com', cookie: `${MARKETING_SESSION_COOKIE}=1` },
      })
    )
    expect(response.status).toBe(403)
    expect(response.headers.has('Access-Control-Allow-Origin')).toBe(false)
  })
})
