import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

import { Migrations } from './Migrations'
import { customRender } from '@/tests/lib/custom-render'
const { state, detail } = vi.hoisted(() => ({
  state: {
    history: [
      { version: '20261223000000', name: 'first' },
      { version: '20261223000001', name: 'second' },
    ],
    pending: true,
  },
  detail: vi.fn(),
}))
vi.mock('@/hooks/misc/useSelectedProject', () => ({
  useSelectedProjectQuery: () => ({ data: { ref: 'fixture', status: 'ACTIVE_HEALTHY' } }),
}))
vi.mock('@/data/database/migrations-query', () => ({
  useMigrationsQuery: () => ({
    data: state.history,
    isPending: false,
    isSuccess: true,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}))
vi.mock('@/data/database/migration-query', () => ({ useMigrationQuery: detail }))
vi.mock('@/state/shortcuts/useShortcut', () => ({ useShortcut: vi.fn() }))
vi.mock('@/components/ui/CodeEditor/CodeEditor', () => ({
  CodeEditor: ({ value, isReadOnly }: { value: string; isReadOnly: boolean }) => (
    <textarea aria-label="Migration SQL" value={value} readOnly={isReadOnly} />
  ),
}))
beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING', 'true')
  state.pending = true
  detail.mockReset().mockImplementation(({ version }: { version?: string }) => ({
    data: version ? { version, statements: ['select 42;'] } : undefined,
    isError: false,
    isPending: state.pending,
    isSuccess: !state.pending,
    refetch: vi.fn(),
  }))
})
it('mounts the read-only SQL editor only after selected migration details load', async () => {
  const view = customRender(<Migrations />)
  await userEvent.click(screen.getAllByRole('button', { name: 'View migration SQL' })[0])
  expect(screen.queryByRole('textbox', { name: 'Migration SQL' })).not.toBeInTheDocument()
  state.pending = false
  view.rerender(<Migrations />)
  const editor = await screen.findByRole('textbox', { name: 'Migration SQL' })
  expect(editor).toHaveValue('select 42;')
  expect(editor).toHaveAttribute('readonly')
  await userEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('textbox', { name: 'Migration SQL' })).not.toBeInTheDocument()
})
it('filters migration names without case sensitivity and preserves the history empty-search state', async () => {
  customRender(<Migrations />)
  await userEvent.type(screen.getByPlaceholderText('Search for a migration'), 'SECOND')
  expect(screen.getByText('second')).toBeInTheDocument()
  expect(screen.queryByText('first')).not.toBeInTheDocument()
  await userEvent.clear(screen.getByPlaceholderText('Search for a migration'))
  await userEvent.type(screen.getByPlaceholderText('Search for a migration'), 'missing')
  expect(screen.queryByText('Run your first migration')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'View migration SQL' })).not.toBeInTheDocument()
})
