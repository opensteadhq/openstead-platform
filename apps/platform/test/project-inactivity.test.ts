import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inactivityAction } from '../src/project-inactivity.ts'

const day = 86_400_000

test('warns on day six and pauses on day seven only after a full delivered warning day', () => {
  assert.equal(inactivityAction(6 * day - 1, 0, null, false), 'wait')
  assert.equal(inactivityAction(6 * day, 0, null, false), 'warn')
  assert.equal(inactivityAction(7 * day, 0, 6 * day, true), 'pause')
  assert.equal(inactivityAction(7 * day, 0, 6 * day + 1, true), 'wait')
  assert.equal(inactivityAction(7 * day + 1, 0, 6 * day + 1, true), 'pause')
})

test('a missing delivery or renewed activity prevents an inactivity pause', () => {
  assert.equal(inactivityAction(20 * day, 0, null, true), 'wait')
  assert.equal(inactivityAction(7 * day, 6 * day, null, false), 'wait')
  assert.equal(inactivityAction(7 * day, 6 * day, 5 * day, true), 'wait')
})
