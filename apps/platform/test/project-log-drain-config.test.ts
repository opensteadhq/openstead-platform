import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergeDrainConfig } from '../src/project-log-drain-config.ts'
import { drainConfigSchema } from '../src/audit-drain-delivery.ts'
test('masked credential edits preserve existing values without forwarding secrets to new destinations', () => {
  const old = drainConfigSchema.parse({
    url: 'https://example.com/logs',
    headers: { Authorization: 'Bearer disposable' },
  })
  assert.equal(
    mergeDrainConfig({ ...old, headers: { authorization: '********' } }, old).headers.authorization,
    'Bearer disposable'
  )
  assert.deepEqual(mergeDrainConfig({ ...old, headers: {} }, old).headers, {})
  assert.throws(() =>
    mergeDrainConfig(
      { ...old, url: 'https://other.example/logs', headers: { Authorization: '********' } },
      old
    )
  )
  assert.throws(() => mergeDrainConfig({ ...old, headers: { New: '********' } }, old))
})
