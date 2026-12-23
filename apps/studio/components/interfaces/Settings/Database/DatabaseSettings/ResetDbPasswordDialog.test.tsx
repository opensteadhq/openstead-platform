import { fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

import { ResetDbPasswordDialog } from './ResetDbPasswordDialog'
import { customRender } from '@/tests/lib/custom-render'

const { mutate, strength } = vi.hoisted(() => ({ mutate: vi.fn(), strength: vi.fn() }))
vi.mock('common', async (original) => ({
  ...(await original<typeof import('common')>()),
  useParams: () => ({ ref: 'fixture' }),
}))
vi.mock('@/hooks/misc/useCheckPermissionsV2', () => ({
  useAsyncCheckPermissionsV2: () => ({ can: true }),
  FGA_PERMISSIONS: { PROJECT: { DATABASE_CONFIG_WRITE: 'write' } },
}))
vi.mock('@/hooks/misc/useSelectedProject', () => ({ useIsProjectActive: () => true }))
vi.mock('@/data/database/database-password-reset-mutation', () => ({
  useDatabasePasswordResetMutation: () => ({ mutate, isPending: false }),
}))
vi.mock('@/lib/password-strength', async (original) => ({
  ...(await original<typeof import('@/lib/password-strength')>()),
  passwordStrength: strength,
}))
beforeEach(() => {
  mutate.mockReset()
  strength.mockReset().mockResolvedValue({ strength: 4, warning: '', message: 'Strong' })
})
it('requires twelve characters and accepts a changed password with the same strength score', async () => {
  customRender(<ResetDbPasswordDialog />)
  await userEvent.click(screen.getByRole('button', { name: 'Reset password' }))
  const input = screen.getByLabelText('New database password')
  const reset = () => screen.getAllByRole('button', { name: 'Reset password' }).at(-1)!
  fireEvent.change(input, { target: { value: 'short123' } })
  await waitFor(() => expect(strength).toHaveBeenCalledWith('short123'))
  expect(reset()).toBeDisabled()
  fireEvent.change(input, { target: { value: 'First-Strong-Password-42!' } })
  await waitFor(() => expect(reset()).toBeEnabled())
  fireEvent.change(input, { target: { value: 'Second-Strong-Password-42!' } })
  await waitFor(() => expect(reset()).toBeEnabled())
  await userEvent.click(reset())
  expect(mutate).toHaveBeenCalledWith({ ref: 'fixture', password: 'Second-Strong-Password-42!' })
})
it('waits for the current asynchronous strength result before enabling reset', async () => {
  let resolve!: (value: { strength: number; warning: string; message: string }) => void
  strength.mockReturnValue(
    new Promise((done) => {
      resolve = done
    })
  )
  customRender(<ResetDbPasswordDialog />)
  await userEvent.click(screen.getByRole('button', { name: 'Reset password' }))
  fireEvent.change(screen.getByLabelText('New database password'), {
    target: { value: 'Pending-Strong-Password-42!' },
  })
  const reset = screen.getAllByRole('button', { name: 'Reset password' }).at(-1)!
  expect(reset).toBeDisabled()
  resolve({ strength: 4, warning: '', message: 'Strong' })
  await waitFor(() => expect(reset).toBeEnabled())
})
