import { render, screen, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PasskeyCheck } from './passkey-check.component'

const passkeys: { id: string; last_used_at: string | null }[] = []
beforeEach(() => {
  passkeys.length = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input)
      const body = path.endsWith('/session')
        ? {
            endpoint: 'http://localhost:8083/project/0123456789abcdef0123/auth/v1',
            anon: 'fixture-key',
            email: 'fixture@example.test',
            password: 'fixture-password',
          }
        : path.includes('/token?')
          ? {
              access_token: 'fixture-session',
              user: { id: 'fixture-user', email: 'fixture@example.test' },
            }
          : passkeys
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
describe('manual passkey verification reload recovery', () => {
  it('restores completed sign-in from server credential usage after remount', async () => {
    passkeys.push({
      id: 'e362c732-a17a-4c6f-9b7a-5c8cc77f3bce',
      last_used_at: '2026-12-24T02:35:37Z',
    })
    const first = render(<PasskeyCheck />)
    expect(await screen.findByText(/Passkey enrollment and sign-in verified/)).toBeTruthy()
    first.unmount()
    render(<PasskeyCheck />)
    expect(await screen.findByText(/Passkey enrollment and sign-in verified/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Sign in with passkey' })).toBeDisabled()
  })
  it('keeps sign-in pending when enrollment has never been used', async () => {
    passkeys.push({ id: 'e362c732-a17a-4c6f-9b7a-5c8cc77f3bce', last_used_at: null })
    render(<PasskeyCheck />)
    expect(await screen.findByText(/Enrollment verified. Select Sign in with passkey/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Sign in with passkey' })).toBeEnabled()
    expect(screen.queryByText(/Passkey enrollment and sign-in verified/)).toBeNull()
  })
})
