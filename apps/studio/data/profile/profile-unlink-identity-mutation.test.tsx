import type { UserIdentity } from '@supabase/supabase-js'
import { act, waitFor } from '@testing-library/react'
import type { platformComponents } from 'api-types'
import { HttpResponse } from 'msw'
import { expect, test, vi } from 'vitest'

import { useProfileQuery } from './profile-query'
import { useUnlinkIdentityMutation } from './profile-unlink-identity-mutation'
import { customRenderHook } from '@/tests/lib/custom-render'
import { addAPIMock } from '@/tests/lib/msw'
import { createMockProfile } from '@/tests/lib/profile-helpers'

const { unlink } = vi.hoisted(() => ({ unlink: vi.fn() }))
vi.mock('@/lib/gotrue', () => ({
  auth: {
    unlinkIdentity: unlink,
    refreshSession: async () => ({ data: { session: null }, error: null }),
  },
}))

test('refreshes the persisted primary email after unlinking its provider', async () => {
  let disconnected = false
  unlink.mockImplementation(async () => {
    disconnected = true
    return { data: {}, error: null }
  })
  addAPIMock({
    method: 'get',
    path: '/platform/profile',
    response: () =>
      HttpResponse.json<platformComponents['schemas']['ProfileResponse_Output']>(
        createMockProfile({
          primary_email: disconnected ? 'remaining@example.com' : 'removed@example.com',
        })
      ),
  })
  const { result } = customRenderHook(() => ({
    profile: useProfileQuery(),
    mutation: useUnlinkIdentityMutation(),
  }))
  await waitFor(() =>
    expect(result.current.profile.data?.primary_email).toBe('removed@example.com')
  )
  const identity: UserIdentity = {
    id: 'provider-user',
    user_id: 'user-id',
    identity_id: 'identity-id',
    provider: 'google',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }
  await act(async () => {
    await result.current.mutation.mutateAsync(identity)
  })
  await waitFor(() =>
    expect(result.current.profile.data?.primary_email).toBe('remaining@example.com')
  )
})
