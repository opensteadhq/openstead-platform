import { PasskeyAuthenticator } from './passkey-authenticator.ts'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomBytes, createHash } from 'node:crypto'
import postgres from 'postgres'
import { sql } from '../src/database.ts'
import { openRuntimeSecrets } from '../src/project-runtime.ts'
import { authConfigSchema } from '../src/project-auth-config.ts'
const f = JSON.parse(await readFile(process.env.OPENSTEAD_AUTH_FIXTURE!, 'utf8'))
const [p] = await sql`select * from openstead.projects where ref=${f.ref}`
assert.equal(p.name, 'F041-F045 Browser Auth', 'Use only the disposable extensions fixture.')
const secrets = openRuntimeSecrets(p.runtime_secrets),
  original = authConfigSchema.parse(secrets.authConfig ?? {})
const db = postgres({
  host: '127.0.0.1',
  port: p.db_port,
  username: 'openstead_admin',
  password: secrets.adminPassword,
  database: 'postgres',
  max: 1,
})
const session = await (
  await fetch('http://localhost:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: f.email, password: f.password }),
  })
).json()
assert.ok(session.access_token)
const root = `/platform/auth/${f.ref}`,
  pub = `/project/${f.ref}/auth/v1`,
  base = 'http://localhost:8083'
async function req(
  path: string,
  method = 'GET',
  body?: unknown,
  extra: Record<string, string> = {}
) {
  return fetch(base + path, {
    method,
    redirect: 'manual',
    headers: {
      Authorization: 'Bearer ' + session.access_token,
      'Content-Type': 'application/json',
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
const keys = await (await req(`/v1/projects/${f.ref}/api-keys?reveal=true`)).json()
const anon = keys.find((k: { name: string }) => k.name === 'anon').api_key,
  service = keys.find((k: { name: string }) => k.name === 'service_role').api_key
async function native(path: string, method = 'GET', body?: unknown, token = '') {
  return req(pub + path, method, body, {
    apikey: anon,
    Authorization: token ? 'Bearer ' + token : '',
  })
}
async function admin(path: string, method = 'GET', body?: unknown) {
  return req(pub + '/admin/oauth/clients' + path, method, body, {
    apikey: service,
    Authorization: 'Bearer ' + service,
  })
}
async function patch(body: unknown) {
  const r = await req(root + '/config', 'PATCH', body)
  assert.equal(r.status, 200, await r.clone().text())
  return r.json()
}
const email = 'f041-' + randomBytes(5).toString('hex') + '@example.test',
  password = 'Openstead-Fixture-42!'
let user = '',
  token = ''
after(async () => {
  try {
    await patch(original)
    if (user) await req(root + '/users/' + user, 'DELETE')
    await db`drop schema if exists f041_fixture cascade`
  } finally {
    await db.end()
    await sql.end()
  }
})
test('native hooks, OAuth server, passkeys configuration and analytics', async (t) => {
  await t.test('native OAuth discovery and RP configuration validation', async () => {
    assert.equal(
      (
        await req(root + '/config', 'PATCH', {
          PASSKEY_ENABLED: true,
          WEBAUTHN_RP_ID: 'localhost',
          WEBAUTHN_RP_DISPLAY_NAME: 'Openstead Test',
          WEBAUTHN_RP_ORIGINS: 'https://unrelated.test',
        })
      ).status,
      400
    )
    await patch({
      OAUTH_SERVER_ENABLED: true,
      PASSKEY_ENABLED: true,
      WEBAUTHN_RP_ID: 'localhost',
      WEBAUTHN_RP_DISPLAY_NAME: 'Openstead Test',
      WEBAUTHN_RP_ORIGINS: 'http://localhost:8082',
      API_MAX_REQUEST_DURATION: 15,
      DB_MAX_POOL_SIZE: 5,
    })
    const discovery = await native('/.well-known/openid-configuration')
    assert.equal(discovery.status, 200, await discovery.clone().text())
    assert.match((await discovery.json()).authorization_endpoint, /\/project\//)
  })
  await t.test('PG signup rejection and custom access token claims', async () => {
    await db`create schema f041_fixture`
    await db`create function f041_fixture.reject_signup(event jsonb) returns jsonb language sql as $$select '{"error":{"http_code":403,"message":"Fixture signup denied"}}'::jsonb$$`
    await db`create function f041_fixture.custom_claim(event jsonb) returns jsonb language sql as $$select jsonb_set(event,'{claims,fixture_claim}','"openstead"'::jsonb)$$`
    let r = await req(root + '/config/hooks', 'PATCH', {
      HOOK_BEFORE_USER_CREATED_ENABLED: true,
      HOOK_BEFORE_USER_CREATED_URI: 'pg-functions://postgres/f041_fixture/reject_signup',
    })
    assert.equal(r.status, 200, await r.clone().text())
    r = await native('/signup', 'POST', { email, password })
    assert.ok(r.status >= 400)
    assert.match(await r.text(), /Fixture signup denied/)
    r = await req(root + '/config/hooks', 'PATCH', {
      HOOK_BEFORE_USER_CREATED_ENABLED: false,
      HOOK_BEFORE_USER_CREATED_URI: null,
      HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: true,
      HOOK_CUSTOM_ACCESS_TOKEN_URI: 'pg-functions://postgres/f041_fixture/custom_claim',
    })
    assert.equal(r.status, 200, await r.clone().text())
    const created = await req(root + '/users', 'POST', { email, password, email_confirm: true })
    assert.equal(created.status, 200, await created.clone().text())
    user = (await created.json()).id
    const login = await native('/token?grant_type=password', 'POST', { email, password })
    assert.equal(login.status, 200, await login.clone().text())
    token = (await login.json()).access_token
    assert.equal(
      JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).fixture_claim,
      'openstead'
    )
    const rest = await req(`/project/${f.ref}/rest/v1/`, 'GET', undefined, {
      apikey: anon,
      Authorization: 'Bearer ' + token,
    })
    assert.equal(rest.status, 200, await rest.clone().text())
    const [grants] =
      await db`select has_function_privilege('anon','f041_fixture.custom_claim(jsonb)','execute') as anon,has_function_privilege('supabase_auth_admin','f041_fixture.custom_claim(jsonb)','execute') as auth`
    assert.equal(grants.anon, false)
    assert.equal(grants.auth, true)
    assert.equal(
      (await req(root + '/config/hooks', 'PATCH', { SITE_URL: 'https://evil.test' })).status,
      400
    )
    assert.equal(
      (
        await req(root + '/config/hooks', 'PATCH', {
          HOOK_SEND_EMAIL_ENABLED: true,
          HOOK_SEND_EMAIL_URI: 'http://127.0.0.1/hook',
        })
      ).status,
      400
    )
  })
  await t.test('OAuth client CRUD, consent, code exchange, userinfo and rotation', async () => {
    const r = await admin('', 'POST', {
      client_name: 'F043 Fixture',
      redirect_uris: ['http://localhost:8082/oauth-fixture'],
      client_type: 'confidential',
      token_endpoint_auth_method: 'client_secret_post',
    })
    assert.equal(r.status, 201, await r.clone().text())
    const created = await r.json()
    const client = created.client_id
    assert.ok(created.client_secret)
    assert.equal(
      (
        await admin('/' + client, 'PUT', {
          client_name: 'F043 Updated',
          redirect_uris: ['http://localhost:8082/oauth-fixture'],
        })
      ).status,
      200
    )
    const verifier = randomBytes(32).toString('base64url'),
      challenge = createHash('sha256').update(verifier).digest('base64url')
    const query = new URLSearchParams({
      client_id: client,
      redirect_uri: 'http://localhost:8082/oauth-fixture',
      response_type: 'code',
      scope: 'openid email profile',
      state: 'fixture',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
    const auth = await native('/oauth/authorize?' + query)
    assert.equal(auth.status, 302, await auth.clone().text())
    const id = new URL(auth.headers.get('location')!).searchParams.get('authorization_id')
    assert.ok(id)
    assert.equal((await native('/oauth/authorizations/' + id, 'GET', undefined, token)).status, 200)
    const consent = await native(
      '/oauth/authorizations/' + id + '/consent',
      'POST',
      { action: 'approve' },
      token
    )
    assert.equal(consent.status, 200, await consent.clone().text())
    const redirect = new URL((await consent.json()).redirect_url)
    assert.equal(redirect.searchParams.get('state'), 'fixture')
    const exchange = await fetch(base + pub + '/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: redirect.searchParams.get('code')!,
        redirect_uri: 'http://localhost:8082/oauth-fixture',
        client_id: client,
        client_secret: created.client_secret,
        code_verifier: verifier,
      }),
    })
    assert.equal(exchange.status, 200, await exchange.clone().text())
    const tokens = await exchange.json()
    const info = await native('/oauth/userinfo', 'GET', undefined, tokens.access_token)
    assert.equal(info.status, 200, await info.clone().text())
    assert.equal((await info.json()).sub, user)
    const rotated = await admin('/' + client + '/regenerate_secret', 'POST')
    assert.equal(rotated.status, 200)
    assert.notEqual((await rotated.json()).client_secret, created.client_secret)
    assert.equal((await admin('/' + client, 'DELETE')).status, 204)
  })
  await t.test(
    'passkey enrollment, sign-in, replay/origin rejection, recovery and revocation',
    async () => {
      assert.equal((await native('/passkeys/registration/options', 'POST', {})).status, 401)
      const registration = await native('/passkeys/registration/options', 'POST', {}, token)
      assert.equal(registration.status, 200, await registration.clone().text())
      const reg = await registration.json()
      assert.equal(reg.options.rp.id, 'localhost')
      assert.ok(reg.challenge_id)
      const authentication = await native('/passkeys/authentication/options', 'POST', {})
      assert.equal(authentication.status, 200, await authentication.clone().text())
      assert.ok((await authentication.json()).challenge_id)
      assert.ok(
        (
          await native(
            '/passkeys/registration/verify',
            'POST',
            { challenge_id: reg.challenge_id, credential: {} },
            token
          )
        ).status >= 400
      )
      assert.equal((await native('/passkeys/', 'GET', undefined, token)).status, 200)
      const authenticator = new PasskeyAuthenticator('localhost', 'http://localhost:8082')
      const registrationOptions = await (
        await native('/passkeys/registration/options', 'POST', {}, token)
      ).json()
      const enrolled = await native(
        '/passkeys/registration/verify',
        'POST',
        {
          challenge_id: registrationOptions.challenge_id,
          credential: authenticator.registration(registrationOptions.options),
        },
        token
      )
      assert.equal(enrolled.status, 200, await enrolled.clone().text())
      const passkey = (await enrolled.json()).id
      assert.ok(passkey)
      const renamed = await native(
        '/passkeys/' + passkey,
        'PATCH',
        { friendly_name: 'Openstead disposable authenticator' },
        token
      )
      assert.equal(renamed.status, 200, await renamed.clone().text())
      const options = await (await native('/passkeys/authentication/options', 'POST', {})).json()
      const assertion = {
        challenge_id: options.challenge_id,
        credential: authenticator.assertion(options.options),
      }
      const signedIn = await native('/passkeys/authentication/verify', 'POST', assertion)
      assert.equal(signedIn.status, 200, await signedIn.clone().text())
      const passkeySession = await signedIn.json()
      assert.equal(passkeySession.user.id, user)
      assert.ok(passkeySession.access_token)
      assert.ok(
        (await native('/passkeys/authentication/verify', 'POST', assertion)).status >= 400,
        'Consumed challenges cannot be replayed'
      )
      const wrongOrigin = await (
        await native('/passkeys/authentication/options', 'POST', {})
      ).json()
      assert.ok(
        (
          await native('/passkeys/authentication/verify', 'POST', {
            challenge_id: wrongOrigin.challenge_id,
            credential: authenticator.assertion(wrongOrigin.options, 'https://unrelated.test'),
          })
        ).status >= 400
      )
      assert.equal((await native('/logout', 'POST', {}, passkeySession.access_token)).status, 204)
      const recover = await native('/recover', 'POST', { email })
      assert.equal(recover.status, 200)
      let recoveryMessage
      for (let attempt = 0; attempt < 30 && !recoveryMessage; attempt++) {
        const inbox = await (await fetch('http://localhost:8025/api/v1/messages')).json()
        const message = inbox.messages.find((m: { To: { Address: string }[] }) =>
          m.To.some((t) => t.Address === email)
        )
        if (message)
          recoveryMessage = await (
            await fetch('http://localhost:8025/api/v1/message/' + message.ID)
          ).json()
        else await new Promise((resolve) => setTimeout(resolve, 100))
      }
      assert.ok(recoveryMessage)
      const link = (recoveryMessage.Text + ' ' + recoveryMessage.HTML).match(
        /http:\/\/localhost:8083\/project\/[a-f0-9]+\/auth\/v1\/verify[^\s<>"\]]+/
      )?.[0]
      assert.ok(link)
      const recovery = await fetch(link.replaceAll('&amp;', '&'), { redirect: 'manual' })
      assert.equal(recovery.status, 303)
      const recoveryToken = new URLSearchParams(
        new URL(recovery.headers.get('location')!).hash.slice(1)
      ).get('access_token')
      assert.ok(recoveryToken)
      assert.equal(
        (await native('/passkeys/' + passkey, 'DELETE', undefined, recoveryToken)).status,
        204
      )
      const removed = await (await native('/passkeys/', 'GET', undefined, recoveryToken)).json()
      assert.ok(!removed.some((key: { id: string }) => key.id === passkey))
      const afterRemoval = await (
        await native('/passkeys/authentication/options', 'POST', {})
      ).json()
      assert.ok(
        (
          await native('/passkeys/authentication/verify', 'POST', {
            challenge_id: afterRemoval.challenge_id,
            credential: authenticator.assertion(afterRemoval.options),
          })
        ).status >= 400
      )

      assert.equal(
        (await native('/token?grant_type=password', 'POST', { email, password })).status,
        200
      )
    }
  )
  await t.test('real metrics and bounded logs; reject unsupported filters', async () => {
    const r = await req(
      `/platform/projects/${f.ref}/analytics/endpoints/auth.metrics?interval=1day`
    )
    assert.equal(r.status, 200, await r.clone().text())
    const rows = (await r.json()).result
    assert.equal(rows.length, 2)
    assert.ok(rows[0].auth_total_requests > 5)
    assert.ok(rows[0].auth_total_errors > 0)
    assert.ok(rows[0].sign_up_count >= 1)
    const q = new URLSearchParams({
      start: new Date(Date.now() - 3600000).toISOString(),
      end: new Date().toISOString(),
      kind: 'responses',
    })
    const errors = await req(`/platform/projects/${f.ref}/auth/logs?` + q)
    assert.equal(errors.status, 200, await errors.clone().text())
    assert.ok((await errors.json()).result.length > 0)
    q.set('kind', 'list')
    const logs = await req(`/platform/projects/${f.ref}/auth/logs?` + q)
    assert.equal(logs.status, 200, await logs.clone().text())
    assert.ok((await logs.json()).result.length > 0)
    q.set('filters', '{"sql":"delete everything"}')
    assert.equal((await req(`/platform/projects/${f.ref}/auth/logs?` + q)).status, 400)
  })
})
