import { render, waitFor, cleanup } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  getSession: vi.fn(),
  signInWithIdToken: vi.fn(),
}))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }))
vi.mock('@/lib/gotrue', () => ({ auth: mocks }))
vi.mock('@/lib/telemetry/track', () => ({ useTrack: () => vi.fn() }))
vi.mock('@/lib/telemetry/use-track-funnel-error', () => ({ useTrackFunnelError: () => vi.fn() }))
vi.mock('@/lib/telemetry/funnel-errors', () => ({ classifyApiError: () => ({}) }))
import { SignInPartner } from './SignInPartner'

describe('partner login', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getSession.mockResolvedValue({ data: { session: null } })
    mocks.signInWithIdToken.mockResolvedValue({ error: null })
    window.history.replaceState(null, '', '/sign-in-partner#partner=google&id_token=test-token')
  })
  afterEach(cleanup)
  it('exchanges a configured partner token and clears it from browser history', async () => {
    render(
      <StrictMode>
        <SignInPartner />
      </StrictMode>
    )
    await waitFor(() =>
      expect(mocks.signInWithIdToken).toHaveBeenCalledWith({
        provider: 'google',
        token: 'test-token',
      })
    )
    expect(window.location.hash).toBe('')
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/sign-in-mfa',
      search: { method: 'google' },
      replace: true,
    })
  })
  it('returns to sign-in rather than reporting success for a rejected token', async () => {
    mocks.signInWithIdToken.mockResolvedValue({ error: new Error('Invalid token') })
    render(
      <StrictMode>
        <SignInPartner />
      </StrictMode>
    )
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({ to: '/sign-in', replace: true })
    )
    expect(mocks.navigate).not.toHaveBeenCalledWith(expect.objectContaining({ to: '/sign-in-mfa' }))
  })
  it('rejects an unconfigured partner without exchanging credentials', async () => {
    window.history.replaceState(null, '', '/sign-in-partner#partner=unknown&id_token=test-token')
    render(
      <StrictMode>
        <SignInPartner />
      </StrictMode>
    )
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({ to: '/sign-in', replace: true })
    )
    expect(mocks.signInWithIdToken).not.toHaveBeenCalled()
  })
})
