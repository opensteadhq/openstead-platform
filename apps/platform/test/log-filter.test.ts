import assert from 'node:assert/strict'
import { test } from 'node:test'
import { matchesLogFilters } from '../src/log-filter.ts'
test('source selection unions positive values while preserving other dimensions and exclusions', () => {
  const filters = [
    { column: 'log_type', operator: 'eq', value: 'postgres' },
    { column: 'log_type', operator: 'eq', value: 'edge function' },
    { column: 'level', operator: 'eq', value: 'error' },
    { column: 'event_message', operator: 'not.ilike', value: 'ignored' },
  ] as const
  assert.equal(
    matchesLogFilters(
      { log_type: 'edge function', level: 'error', event_message: 'failed' },
      filters
    ),
    true
  )
  assert.equal(matchesLogFilters({ log_type: 'postgres', level: 'warning' }, filters), false)
  assert.equal(matchesLogFilters({ log_type: 'storage', level: 'error' }, filters), false)
  assert.equal(
    matchesLogFilters({ log_type: 'storage', level: 'error' }, filters, 'log_type'),
    true
  )
  assert.equal(
    matchesLogFilters({ log_type: 'postgres', level: 'error', event_message: 'IGNORED' }, filters),
    false
  )
})
