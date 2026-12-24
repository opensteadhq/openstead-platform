import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  authConfigSchema,
  parseAuthConfigPatch,
  validateAuthConfig,
  authEnvironment,
} from '../src/project-auth-config.ts'
import { postgresHook } from '../src/project-auth-hooks.ts'
import { parseAuthLog, matchesAuthLog } from '../src/project-auth-log-format.ts'

test('hook references accept application identifiers and reject engine schemas and SQL fragments', () => {
  assert.deepEqual(postgresHook('pg-functions://postgres/public/access_claim'), {
    schema: 'public',
    name: 'access_claim',
  })
  for (const uri of [
    'pg-functions://postgres/auth/users',
    'pg-functions://postgres/public/f();drop',
    'pg-functions://other/public/f',
  ])
    assert.throws(() => postgresHook(uri))
  assert.equal(postgresHook('https://example.test/hook'), null)
  assert.deepEqual(
    parseAuthConfigPatch({ HOOK_SEND_EMAIL_URI: null, HOOK_SEND_EMAIL_SECRETS: null }),
    { HOOK_SEND_EMAIL_URI: '', HOOK_SEND_EMAIL_SECRETS: '' }
  )
})
test('native duration and pool units preserve reserved project connections', () => {
  const env = authEnvironment(
    validateAuthConfig({
      ...authConfigSchema.parse({}),
      API_MAX_REQUEST_DURATION: 15,
      DB_MAX_POOL_SIZE_UNIT: 'percent',
      DB_MAX_POOL_SIZE: 25,
    }),
    'https://example.test'
  )
  assert.equal(env.GOTRUE_API_MAX_REQUEST_DURATION, '15s')
  assert.equal(env.GOTRUE_DB_CONN_PERCENTAGE, '25')
  assert.equal(env.GOTRUE_DB_MAX_POOL_SIZE, '0')
  assert.throws(() => validateAuthConfig({ ...authConfigSchema.parse({}), DB_MAX_POOL_SIZE: 30 }))
  assert.throws(() =>
    validateAuthConfig({
      ...authConfigSchema.parse({}),
      DB_MAX_POOL_SIZE_UNIT: 'percent',
      DB_MAX_POOL_SIZE: 70,
    })
  )
})
test('OAuth consent URLs and WebAuthn RP origins are validated before apply', () => {
  const defaults = authConfigSchema.parse({})
  for (const path of ['//external.test', '/consent?redirect=other', 'https://external.test'])
    assert.throws(() =>
      validateAuthConfig({
        ...defaults,
        OAUTH_SERVER_ENABLED: true,
        OAUTH_SERVER_AUTHORIZATION_PATH: path,
      })
    )
  const passkey = {
    ...defaults,
    PASSKEY_ENABLED: true,
    WEBAUTHN_RP_ID: 'example.test',
    WEBAUTHN_RP_DISPLAY_NAME: 'Openstead',
    WEBAUTHN_RP_ORIGINS: 'https://app.example.test',
  }
  assert.equal(validateAuthConfig(passkey).PASSKEY_ENABLED, true)
  for (const origin of [
    'http://example.test',
    'https://unrelated.test',
    'https://example.test/path',
  ])
    assert.throws(() => validateAuthConfig({ ...passkey, WEBAUTHN_RP_ORIGINS: origin }))
})
test('Auth log metadata excludes native credentials and distinct events have stable distinct IDs', () => {
  const first = JSON.stringify({
    time: '2026-12-23T12:00:00Z',
    level: 'error',
    status: 401,
    path: '/token',
    msg: 'request completed',
    error: 'private@example.test password secret',
    password: 'secret',
    access_token: 'private',
  })
  const row = parseAuthLog(first)!
  assert.ok(row)
  assert.doesNotMatch(JSON.stringify(row), /private|secret/)
  assert.match(row.id, /^[a-f0-9]{64}$/)
  assert.equal(parseAuthLog(first)!.id, row.id)
  assert.notEqual(parseAuthLog(first.replace('/token', '/signup'))!.id, row.id)
  assert.equal(matchesAuthLog(row, { status_code: { client_error: true } }), true)
  assert.equal(matchesAuthLog(row, { status_code: { success: true } }), false)
  assert.equal(
    matchesAuthLog(row, { endpoints: { authentication: true }, search_query: '/token' }),
    true
  )
  assert.equal(parseAuthLog('not json'), null)
})

test('report ingestion retains audit dimensions without retaining private traits', () => {
  const row = parseAuthLog(
    JSON.stringify({
      time: '2026-12-24T12:00:00Z',
      duration: 123456,
      auth_event: {
        action: 'login',
        actor_id: 'disposable-user',
        traits: { provider: 'google', email: 'private@example.test' },
      },
    })
  )
  assert.equal(row?.log_attributes['auth_event.action'], 'login')
  assert.equal(row?.log_attributes['auth_event.traits.provider'], 'google')
  assert.equal(row?.log_attributes.duration, '123456')
  assert.ok(!row?.event_message.includes('private@example.test'))
})
