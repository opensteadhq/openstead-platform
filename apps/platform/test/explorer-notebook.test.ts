import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareNotebook } from '../src/explorer-notebook.ts'
test('notebook cells receive stable server identities and reject forged or duplicate identities', () => {
  const original = prepareNotebook({
    schema_version: 1,
    cells: [{ _tag: 'markdown_cell', text: 'Hello' }],
  })
  assert(original.cells[0]._id)
  const edited = prepareNotebook(
    { ...original, cells: [{ ...original.cells[0], text: 'Edited' }] },
    original
  )
  assert.equal(edited.cells[0]._id, original.cells[0]._id)
  assert.throws(() => prepareNotebook(original))
  assert.throws(() =>
    prepareNotebook({ ...original, cells: [original.cells[0], original.cells[0]] }, original)
  )
})
test('notebooks preserve SQL as data and validate log time boundaries', () => {
  const value = prepareNotebook({
    schema_version: 1,
    cells: [{ _tag: 'database_cell', sql: 'select 1', row_limit: 100 }],
  })
  assert.equal(value.cells[0]._tag, 'database_cell')
  assert.throws(() =>
    prepareNotebook({
      schema_version: 1,
      cells: [
        {
          _tag: 'log_cell',
          sql: 'select 1',
          time_range: {
            _tag: 'absolute_time_range',
            start: '2026-12-25T00:00:00Z',
            end: '2026-12-24T00:00:00Z',
          },
        },
      ],
    })
  )
})
