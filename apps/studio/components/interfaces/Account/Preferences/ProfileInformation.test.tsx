import { fireEvent, screen, waitFor } from '@testing-library/react'
import type { platformComponents } from 'api-types'
import { HttpResponse } from 'msw'
import { describe, expect, test, vi } from 'vitest'

import { ProfileInformation } from './ProfileInformation'
import { customRender } from '@/tests/lib/custom-render'
import { addAPIMock, type APIErrorBody } from '@/tests/lib/msw'
import { createMockProfile, createMockProfileContext } from '@/tests/lib/profile-helpers'

vi.mock('@/lib/gotrue', () => ({
  auth: {
    getUser: async () => ({
      data: {
        user: {
          email: 'account@example.com',
          identities: [{ provider: 'email', identity_data: { email: 'account@example.com' } }],
        },
      },
      error: null,
    }),
  },
}))
const profile = createMockProfile({
  primary_email: 'account@example.com',
  first_name: 'Ada',
  last_name: 'Lovelace',
  username: 'ada',
})

describe('ProfileInformation', () => {
  test('keeps failed edits, locks an in-flight save, and resets to persisted normalized values', async () => {
    const saving = Promise.withResolvers<void>()
    let attempts = 0
    addAPIMock({
      method: 'patch',
      path: '/platform/profile',
      response: async () => {
        attempts++
        if (attempts === 1)
          return HttpResponse.json<APIErrorBody>({ message: 'Please try again' }, { status: 400 })
        await saving.promise
        return HttpResponse.json<platformComponents['schemas']['ProfileResponse_Output']>({
          ...profile,
          username: 'ada-dev',
        })
      },
    })
    addAPIMock({
      method: 'get',
      path: '/platform/profile',
      response: { ...profile, username: 'ada-dev' },
    })
    customRender(<ProfileInformation />, { profileContext: createMockProfileContext({ profile }) })
    const name = await screen.findByRole('textbox', { name: 'Username' })
    const save = screen.getByRole('button', { name: 'Save' })
    fireEvent.change(name, { target: { value: ' ada-dev ' } })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.click(save)
    await waitFor(() => expect(attempts).toBe(1))
    await waitFor(() => expect(save).toBeEnabled())
    expect(name).toHaveValue(' ada-dev ')
    fireEvent.click(save)
    await waitFor(() => expect(name).toBeDisabled())
    saving.resolve()
    await waitFor(() => expect(name).toHaveValue('ada-dev'))
    expect(save).toBeDisabled()
    fireEvent.change(name, { target: { value: 'unsaved' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(name).toHaveValue('ada-dev')
  })
})
