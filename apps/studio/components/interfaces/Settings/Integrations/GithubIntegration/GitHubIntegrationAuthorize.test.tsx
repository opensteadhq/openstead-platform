import { render, screen } from '@testing-library/react'
import { StrictMode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { Route } from '@/routes/integrations/github/authorize'

const state = vi.hoisted(() => ({
  params: {} as Record<string, string | undefined>,
  mutate: vi.fn(),
}))
vi.mock('common', () => ({ useParams: () => state.params }))
vi.mock('@/data/integrations/github-authorization-create-mutation', () => ({
  useGitHubAuthorizationCreateMutation: () => ({
    mutate: state.mutate,
    isSuccess: false,
    isError: false,
    isPending: false,
  }),
}))

const Component = Route.options.component!

describe('GitHub integration callback', () => {
  beforeEach(() => {
    state.params = {}
    state.mutate.mockClear()
  })

  it('exchanges a one-time OAuth code only once during Strict Mode effect replay', () => {
    state.params = { code: 'one-time-code', state: 'account-bound-state' }
    render(
      <StrictMode>
        <Component />
      </StrictMode>
    )
    expect(state.mutate).toHaveBeenCalledExactlyOnceWith({
      code: 'one-time-code',
      state: 'account-bound-state',
    })
  })

  it.each([{ error: 'access_denied' }, { code: 'missing-state' }, {}])(
    'offers an exit instead of indefinite completion for invalid callbacks: %j',
    (params) => {
      state.params = params
      render(<Component />)
      expect(
        screen.getByRole('heading', { name: 'GitHub authorization was not completed' })
      ).toBeVisible()
      expect(
        screen.getByText('Close this window and connect GitHub again from Openstead.')
      ).toBeVisible()
      expect(state.mutate).not.toHaveBeenCalled()
    }
  )
})
