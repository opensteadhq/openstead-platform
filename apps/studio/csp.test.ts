import { afterEach, describe, expect, it, vi } from 'vitest'

import { getCSP } from './csp'

afterEach(() => vi.unstubAllEnvs())

describe('project host CSP', () => {
  it('allows Openstead project API and WebSocket connections when server routing is enabled', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING', 'true')

    const connectSrc = getCSP().split('; ').find((directive) => directive.startsWith('connect-src '))

    expect(connectSrc).toContain('https://*.ostead.click')
    expect(connectSrc).toContain('wss://*.ostead.click')
  })

  it('does not allow Openstead project hosts in other deployments', () => {
    vi.stubEnv('NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING', 'false')

    expect(getCSP()).not.toContain('*.ostead.click')
  })
})
