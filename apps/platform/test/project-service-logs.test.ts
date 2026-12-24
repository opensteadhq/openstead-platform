import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseServiceLog } from '../src/project-service-logs.ts'
test('native logs redact credentials and preserve stable replay identity and severity', () => {
  const line =
    '2026-12-24T10:00:00.123456789Z ERROR postgres://user:password@db/test Bearer abc123.def secret-line'
  const parsed = parseServiceLog('container', line, 'postgres', ['secret-line'])!
  assert.equal(parsed.level, 'error')
  assert.equal(parsed.timestamp, Date.parse('2026-12-24T10:00:00.123Z') * 1000)
  assert.ok(!parsed.event_message.includes('password'))
  assert.ok(!parsed.event_message.includes('abc123.def'))
  assert.ok(!parsed.event_message.includes('secret-line'))
  assert.equal(parsed.id, parseServiceLog('container', line, 'postgres')!.id)
  assert.notEqual(parsed.id, parseServiceLog('replacement', line, 'postgres')!.id)
})
test('unframed and invalid native timestamps never advance a log cursor', () => {
  assert.equal(parseServiceLog('c', 'arbitrary line', 'postgres'), null)
  assert.equal(parseServiceLog('c', '2026-99-99T00:00:00Z hi', 'postgres'), null)
})

test('pipeline console formatting never leaks terminal escape sequences', () => {
  const row = parseServiceLog(
    'pipeline',
    '2026-12-24T10:00:00Z \u001b[32mINFO\u001b[0m streaming changes',
    'pipelines'
  )!
  assert.equal(row.event_message, 'INFO streaming changes')
  assert.equal(row.level, 'success')
})
