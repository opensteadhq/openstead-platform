// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

const { init } = vi.hoisted(() => ({ init: vi.fn() }))
vi.mock('@instatus/otel/browser/tracing', () => ({ init }))

async function loadInitializer() {
  vi.resetModules()
  const { initInstatusBrowser } = await import('./instatus.tanstack')
  return initInstatusBrowser
}

describe('Studio browser monitoring', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('skips initialization on the server', async () => {
    const initialize = await loadInitializer()
    vi.stubGlobal('window', undefined)
    initialize()
    expect(init).not.toHaveBeenCalled()
  })

  it('initializes the Studio browser client once', async () => {
    const initialize = await loadInitializer()
    initialize()
    initialize()
    expect(init).toHaveBeenCalledTimes(1)
    expect(init).toHaveBeenCalledWith(expect.objectContaining({
      serviceName: 'openstead-studio',
      tracesSampleRate: 0.25,
      dsn: expect.stringContaining('api.dashboard.instatus.com'),
    }))
  })
})
