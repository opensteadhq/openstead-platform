import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { issuedAuthUser } from '../src/quota-active-users.ts'
import { sql } from '../src/database.ts'

after(() => sql.end())
const userId = '11111111-1111-4111-8111-111111111111'
test('counts session issuance but not user creation or authorization-code redirects', () => {
  assert.equal(issuedAuthUser({ user: { id: userId } }, null), undefined)
  assert.equal(issuedAuthUser({}, 'https://app.example.com/callback?code=opaque-code'), undefined)
  assert.equal(
    issuedAuthUser({ access_token: 'opaque-session', user: { id: userId } }, null),
    userId
  )
})
test('identifies the user in Auth-issued implicit redirect sessions', () => {
  const token =
    'header.' + Buffer.from(JSON.stringify({ sub: userId })).toString('base64url') + '.signature'
  assert.equal(issuedAuthUser({}, 'https://app.example.com/#access_token=' + token), userId)
  assert.throws(() => issuedAuthUser({ access_token: 'invalid-session' }, null))
})
