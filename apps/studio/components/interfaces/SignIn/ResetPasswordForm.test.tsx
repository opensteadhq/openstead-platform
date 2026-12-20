import { fireEvent, screen, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { beforeEach, expect, test, vi } from 'vitest'

import { ResetPasswordForm } from './ResetPasswordForm'
import { customRender, createTestRouter } from '@/tests/lib/custom-render'

const mocks = vi.hoisted(() => ({ updateUser: vi.fn(), signOut: vi.fn(), navigate: vi.fn() }))
vi.mock('@/lib/gotrue', () => ({ auth: mocks, getReturnToPath: () => '/organizations' }))
vi.mock('@/lib/navigation', () => ({ navigateToUrl: mocks.navigate }))
vi.mock('@/lib/error-reporting', () => ({ captureCriticalError: vi.fn() }))
beforeEach(() => {
  vi.clearAllMocks()
  mocks.updateUser.mockResolvedValue({ data: { user: null }, error: null })
  mocks.signOut.mockResolvedValue({ error: null })
  vi.spyOn(toast, 'success')
  vi.spyOn(toast, 'error')
})
async function submit() {
  customRender(<ResetPasswordForm />, { router: createTestRouter('/reset-password') })
  fireEvent.change(screen.getByLabelText('Password'), {
    target: { value: 'Recovered-Openstead-42!' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Save new password' }))
}
test('reports success only after other sessions have been revoked', async () => {
  await submit()
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalled())
  expect(mocks.signOut).toHaveBeenCalledWith({ scope: 'others' })
  expect(toast.success).toHaveBeenCalledWith('Password saved successfully!', expect.anything())
})
test('does not report complete success when session revocation fails', async () => {
  mocks.signOut.mockResolvedValue({ error: new Error('Auth unavailable') })
  await submit()
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining('other sessions could not be signed out'),
      expect.anything()
    )
  )
  expect(toast.success).not.toHaveBeenCalled()
  expect(mocks.navigate).not.toHaveBeenCalled()
})
