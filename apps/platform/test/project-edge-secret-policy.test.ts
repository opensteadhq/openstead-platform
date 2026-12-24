import { test } from 'node:test'
import assert from 'node:assert/strict'
import { edgeSecretName } from '../src/project-edge-secrets.ts'

test('runtime-owned names cannot be overridden through custom function secrets', () => {
  for (const name of [
    'SUPABASE_URL',
    'OPENSTEAD_URL',
    'FUNCTION_ENTRYPOINT',
    'DENO_DEPLOYMENT_ID',
    'SB_REGION',
    'PATH',
    'HOME',
    'LD_PRELOAD',
    'NODE_OPTIONS',
    'supabase_url',
  ]) {
    assert.equal(edgeSecretName.safeParse(name).success, false, name)
  }
})
test('custom secret names accept application configuration but reject invalid names', () => {
  for (const name of ['PAYMENTS_KEY', 'APP_CONFIG', '_PRIVATE_VALUE'])
    assert.equal(edgeSecretName.safeParse(name).success, true)
  for (const name of ['', '1KEY', 'KEY=VALUE', 'KEY\nVALUE', 'KEY-WITH-DASH'])
    assert.equal(edgeSecretName.safeParse(name).success, false)
})
