import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import { generateKeyPair, exportJWK, SignJWT, decodeJwt } from 'jose'
import * as OTPAuth from 'otpauth'
import { config } from '../src/config.ts'
import { sql } from '../src/database.ts'
import { openRuntimeSecrets } from '../src/project-runtime.ts'
import { authConfigSchema, authEnvironment } from '../src/project-auth-config.ts'
const f = JSON.parse(await readFile(process.env.OPENSTEAD_AUTH_FIXTURE!, 'utf8'))
const base = 'http://localhost:8083',
  root = `/platform/auth/${f.ref}`,
  pub = `/project/${f.ref}/auth/v1`
const login = await (
  await fetch('http://localhost:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: f.email, password: f.password }),
  })
).json()
assert.ok(login.access_token)
async function req(
  path: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {}
) {
  return fetch(base + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + login.access_token,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
const [p] = await sql`select * from openstead.projects where ref=${f.ref}`
assert.equal(p.name, 'F036-F040 Browser Auth', 'Use only the disposable Auth fixture.')
const original = authConfigSchema.parse(openRuntimeSecrets(p.runtime_secrets).authConfig ?? {})
const keys = await (await req(`/v1/projects/${f.ref}/api-keys?reveal=true`)).json()
const anon = keys.find((k: { name: string }) => k.name === 'anon').api_key
const prefix = 'f036-' + randomBytes(5).toString('hex'),
  password = 'Openstead-Application-42!'
const users: string[] = []
async function native(path: string, body?: unknown, token = '', method = 'POST') {
  return req(pub + path, method, body, {
    apikey: anon,
    Authorization: token ? 'Bearer ' + token : '',
  })
}
async function patch(config: unknown) {
  const r = await req(root + '/config', 'PATCH', config)
  assert.equal(r.status, 200, await r.clone().text())
  return r.json()
}
async function mail(email: string) {
  for (let i = 0; i < 30; i++) {
    const list = await (await fetch('http://localhost:8025/api/v1/messages')).json()
    const m = list.messages.find((m: { To: { Address: string }[] }) =>
      m.To.some((t) => t.Address === email)
    )
    if (m) return (await fetch('http://localhost:8025/api/v1/message/' + m.ID)).json()
    await new Promise((r) => setTimeout(r, 100))
  }
  throw Error('Application email was not delivered')
}
after(async () => {
  for (const id of users) await req(root + '/users/' + id, 'DELETE')
  await patch(original)
  await sql.end()
})
test('project Auth administration, delivery, sessions, MFA and third-party token acceptance', async (t) => {
  let id = '',
    token = ''
  await t.test('hours and seconds map to native duration units', () => {
    const env = authEnvironment(
      authConfigSchema.parse({ SESSIONS_TIMEBOX: 24, SMTP_MAX_FREQUENCY: 2 }),
      'https://example.test'
    )
    assert.equal(env.GOTRUE_SESSIONS_TIMEBOX, '24h')
    assert.equal(env.GOTRUE_SMTP_MAX_FREQUENCY, '2s')
  })
  await t.test('configuration applies and runtime secret injection is rejected', async () => {
    await patch({
      SMTP_MAX_FREQUENCY: 1,
      RATE_LIMIT_EMAIL_SENT: 200,
      SMTP_HOST: null,
      SMTP_USER: null,
      SMTP_PASS: null,
      SMTP_PORT: null,
    })
    await patch({ SMTP_PASS: 'fixture-only-secret' })
    assert.equal((await req(root + '/config', 'PATCH', { JWT_SECRET: 'forbidden' })).status, 400)
  })
  await t.test('native user creation, login, user SQL and duplicate rejection', async () => {
    const email = prefix + '@example.test'
    const created = await req(root + '/users', 'POST', { email, password, email_confirm: true })
    assert.equal(created.status, 200, await created.clone().text())
    id = (await created.json()).id
    users.push(id)
    const r = await native('/token?grant_type=password', { email, password })
    assert.equal(r.status, 200, await r.clone().text())
    token = (await r.json()).access_token
    assert.equal(decodeJwt(token).role, 'authenticated')
    assert.equal(
      (await req(root + '/users', 'POST', { email, password, email_confirm: true })).status,
      422
    )
    const rows = await req(`/platform/pg-meta/${f.ref}/query?name=users-infinite`, 'POST', {
      query: 'select id from auth.users',
    })
    assert.ok((await rows.json()).some((u: { id: string }) => u.id === id))
    assert.equal(
      (
        await req(`/platform/pg-meta/${f.ref}/query?name=users-count`, 'POST', {
          query: 'delete from auth.users',
        })
      ).status,
      403
    )
    assert.equal((await native('/admin/users', undefined, '', 'GET')).status, 403)
  })
  await t.test('ban denies sign-in and unban restores access', async () => {
    assert.equal((await req(root + '/users/' + id, 'PATCH', { ban_duration: '1h' })).status, 200)
    assert.ok(
      (await native('/token?grant_type=password', { email: prefix + '@example.test', password }))
        .status >= 400
    )
    assert.equal((await req(root + '/users/' + id, 'PATCH', { ban_duration: 'none' })).status, 200)
  })
  await t.test('native TOTP enrollment, challenge, verification and factor removal', async () => {
    const r = await native('/factors', { factor_type: 'totp', friendly_name: prefix }, token)
    assert.equal(r.status, 200, await r.clone().text())
    const factor = await r.json()
    const challenge = await (await native(`/factors/${factor.id}/challenge`, {}, token)).json()
    const otp = new OTPAuth.TOTP({
      secret: OTPAuth.Secret.fromBase32(factor.totp.secret),
    }).generate()
    const verify = await native(
      `/factors/${factor.id}/verify`,
      { challenge_id: challenge.id, code: otp },
      token
    )
    assert.equal(verify.status, 200, await verify.clone().text())
    assert.equal((await req(root + '/users/' + id + '/factors', 'DELETE')).status, 200)
  })
  await t.test('password policy, disabled signup and CAPTCHA are enforced', async () => {
    await patch({ PASSWORD_MIN_LENGTH: 12, DISABLE_SIGNUP: true })
    assert.ok(
      (await native('/signup', { email: prefix + '-disabled@example.test', password })).status >=
        400
    )
    await patch({ DISABLE_SIGNUP: false })
    assert.ok(
      (await native('/signup', { email: prefix + '-weak@example.test', password: 'short' }))
        .status >= 400
    )
    assert.equal(
      (
        await req(root + '/config', 'PATCH', {
          SECURITY_CAPTCHA_ENABLED: true,
          SECURITY_CAPTCHA_SECRET: '',
        })
      ).status,
      400
    )
    await patch({ SECURITY_CAPTCHA_ENABLED: true, SECURITY_CAPTCHA_SECRET: 'local-test-secret' })
    assert.ok(
      (await native('/signup', { email: prefix + '-captcha@example.test', password })).status >= 400
    )
    await patch({ SECURITY_CAPTCHA_ENABLED: false, SECURITY_CAPTCHA_SECRET: '' })
  })
  await t.test('custom email delivery, invitation and confirmation redirect', async () => {
    await patch({
      MAILER_SUBJECTS_CONFIRMATION: 'Openstead application confirmation',
      MAILER_TEMPLATES_CONFIRMATION_CONTENT:
        '<h2>Openstead test</h2><a href="{{ .ConfirmationURL }}">Verify</a>',
    })
    const email = prefix + '-signup@example.test'
    const r = await native('/signup', { email, password })
    assert.equal(r.status, 200, await r.clone().text())
    users.push((await r.json()).id)
    const message = await mail(email)
    assert.ok(message.HTML.includes('Openstead test'))
    const link = (message.Text + ' ' + message.HTML).match(
      /http:\/\/localhost:8083\/project\/[a-f0-9]+\/auth\/v1\/verify[^\s<>"\]]+/
    )?.[0]
    assert.ok(link)
    const confirmed = await fetch(link.replaceAll('&amp;', '&'), { redirect: 'manual' })
    assert.equal(confirmed.status, 303)
    assert.ok(confirmed.headers.get('location')?.startsWith('http://localhost:3000'))
    const invited = await req(root + '/invite', 'POST', { email: prefix + '-invite@example.test' })
    assert.equal(invited.status, 200, await invited.clone().text())
    users.push((await invited.json()).id)
    await mail(prefix + '-invite@example.test')
  })
  await t.test('session settings affect expiry and logout revokes refresh', async () => {
    await patch({
      JWT_EXP: 600,
      SESSIONS_TIMEBOX: 2,
      SESSIONS_INACTIVITY_TIMEOUT: 1,
      SESSIONS_SINGLE_PER_USER: true,
    })
    const r = await native('/token?grant_type=password', {
      email: prefix + '@example.test',
      password,
    })
    assert.equal(r.status, 200, await r.clone().text())
    const data = await r.json()
    assert.equal(data.expires_in, 600)
    assert.equal((await native('/logout', {}, data.access_token)).status, 204)
    assert.ok(
      (await native('/token?grant_type=refresh_token', { refresh_token: data.refresh_token }))
        .status >= 400
    )
  })
  await t.test('third-party public key configuration and revocation', async () => {
    const { publicKey, privateKey } = await generateKeyPair('ES256')
    const key = await exportJWK(publicKey)
    key.kid = prefix
    const path = `/v1/projects/${f.ref}/config/auth/third-party-auth`
    const r = await req(path, 'POST', {
      oidc_issuer_url: 'https://issuer.example.test',
      custom_jwks: { keys: [key] },
    })
    assert.equal(r.status, 201, await r.clone().text())
    const integration = await r.json()
    const { normalizeThirdPartyToken } = await import('../src/project-third-party-auth.ts')
    const secret = openRuntimeSecrets(p.runtime_secrets).jwtSecret
    const external = await new SignJWT({ sub: id })
      .setProtectedHeader({ alg: 'ES256', kid: prefix })
      .setIssuer('https://issuer.example.test')
      .setExpirationTime('5m')
      .sign(privateKey)
    try {
      assert.ok(await normalizeThirdPartyToken(f.ref, external, secret))
      assert.equal((await req(path + '/' + integration.id, 'DELETE')).status, 200)
      await assert.rejects(normalizeThirdPartyToken(f.ref, external, secret))
    } finally {
      await req(path + '/' + integration.id, 'DELETE')
    }
  })
  await t.test('application tokens enforce RLS and cannot become account sessions', async () => {
    assert.match(id, /^[a-f0-9-]{36}$/)
    const query = `create table public.f036_auth_acceptance(id integer primary key,owner_id uuid); insert into public.f036_auth_acceptance values(1,'${id}'); alter table public.f036_auth_acceptance enable row level security; create policy own_rows on public.f036_auth_acceptance for select to authenticated using(owner_id=auth.uid()); notify pgrst,'reload schema';`
    const setup = await req(
      `/platform/pg-meta/${f.ref}/query?name=sql-editor`,
      'POST',
      { query },
      { 'x-openstead-query-id': randomUUID() }
    )
    assert.equal(setup.status, 200, await setup.clone().text())
    const fresh = await native('/token?grant_type=password', {
      email: prefix + '@example.test',
      password,
    })
    const appToken = (await fresh.json()).access_token
    assert.ok(appToken)
    try {
      const url = base + `/project/${f.ref}/rest/v1/f036_auth_acceptance`
      let matched = false
      for (let i = 0; i < 30; i++) {
        const response = await fetch(url, {
          headers: { apikey: anon, Authorization: 'Bearer ' + appToken },
        })
        if (response.ok) {
          assert.equal((await response.json()).length, 1)
          matched = true
          break
        }
        assert.equal(response.status, 404, await response.clone().text())
        await new Promise((r) => setTimeout(r, 100))
      }
      assert.ok(matched)
      assert.deepEqual(await (await fetch(url, { headers: { apikey: anon } })).json(), [])
      assert.equal(
        (await req('/platform/profile', 'GET', undefined, { Authorization: 'Bearer ' + appToken }))
          .status,
        401
      )
      assert.ok((await native('/user', undefined, login.access_token, 'GET')).status >= 400)
    } finally {
      const dropped = await req(
        `/platform/pg-meta/${f.ref}/query?name=sql-editor`,
        'POST',
        { query: 'drop table public.f036_auth_acceptance' },
        { 'x-openstead-query-id': randomUUID() }
      )
      assert.equal(dropped.status, 200)
    }
  })
  await t.test(
    'strangers and read-only members cannot administer Auth or retrieve secrets',
    async () => {
      const adminKey = await new SignJWT({ role: 'service_role' })
        .setProtectedHeader({ alg: 'HS256' })
        .setExpirationTime('2m')
        .sign(new TextEncoder().encode(config.AUTH_JWT_SECRET))
      const created = await fetch('http://localhost:9999/admin/users', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + adminKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: prefix + '-readonly@example.test',
          password,
          email_confirm: true,
        }),
      })
      assert.equal(created.status, 200, await created.clone().text())
      const account = await created.json()
      try {
        const signed = await (
          await fetch('http://localhost:9999/token?grant_type=password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: account.email, password }),
          })
        ).json()
        const headers = { Authorization: 'Bearer ' + signed.access_token }
        assert.equal((await req(root + '/config', 'GET', undefined, headers)).status, 404)
        await sql`insert into openstead.memberships(organization_id,user_id,role) values(${f.organization_id},${account.id},'readonly')`
        const read = await req(root + '/config', 'GET', undefined, headers)
        assert.equal(read.status, 200)
        assert.equal((await read.json()).SMTP_PASS, '')
        assert.equal(
          (await req(root + '/config', 'PATCH', { SITE_URL: 'https://example.test' }, headers))
            .status,
          403
        )
        assert.equal(
          (
            await req(
              root + '/users',
              'POST',
              { email: prefix + '-forbidden@example.test', password, email_confirm: true },
              headers
            )
          ).status,
          403
        )
        assert.equal((await req(root + '/users/' + id, 'DELETE', undefined, headers)).status, 403)
      } finally {
        await sql`delete from auth.users where id=${account.id}`
      }
    }
  )
  await t.test('configured OAuth provider starts at its project-scoped callback', async () => {
    await patch({
      EXTERNAL_GITHUB_ENABLED: true,
      EXTERNAL_GITHUB_CLIENT_ID: 'local-check',
      EXTERNAL_GITHUB_SECRET: 'local-check-secret',
    })
    const settings = await req(pub + '/settings')
    assert.equal((await settings.json()).external.github, true)
    const response = await fetch(base + pub + '/authorize?provider=github', { redirect: 'manual' })
    assert.equal(response.status, 302)
    const redirect = new URL(response.headers.get('location')!)
    assert.equal(redirect.hostname, 'github.com')
    assert.equal(redirect.searchParams.get('redirect_uri'), base + pub + '/callback')
    await patch({
      EXTERNAL_GITHUB_ENABLED: false,
      EXTERNAL_GITHUB_CLIENT_ID: '',
      EXTERNAL_GITHUB_SECRET: '',
    })
  })
  await t.test(
    'scoped Auth tokens enforce organization boundaries and redact secrets',
    async () => {
      const issued: string[] = []
      async function issue(slug: string) {
        const response = await req('/platform/profile/scoped-access-tokens', 'POST', {
          name: prefix,
          permissions: ['auth_config_read'],
          organization_slugs: [slug],
        })
        assert.equal(response.status, 201, await response.clone().text())
        const result = await response.json()
        issued.push(result.id)
        return { Authorization: 'Bearer ' + result.token }
      }
      try {
        const own = await issue(f.org)
        const read = await req(root + '/config', 'GET', undefined, own)
        assert.equal(read.status, 200)
        assert.equal((await read.json()).SMTP_PASS, '')
        assert.equal(
          (await req(root + '/config', 'PATCH', { SITE_URL: 'https://example.test' }, own)).status,
          403
        )
        const otherResponse = await req('/platform/organizations', 'POST', {
          name: prefix + ' token boundary',
          tier: 'tier_free',
        })
        assert.equal(otherResponse.status, 201)
        const other = await otherResponse.json()
        const wrong = await issue(other.slug)
        assert.equal((await req(root + '/config', 'GET', undefined, wrong)).status, 404)
        await sql`delete from openstead.organizations where id=${other.id} and slug=${other.slug}`
      } finally {
        for (const id of issued) await req('/platform/profile/scoped-access-tokens/' + id, 'DELETE')
      }
    }
  )
  await t.test(
    'custom OAuth provider create, update, list and delete use the original runtime API',
    async () => {
      const serverKey = keys.find((k: { name: string }) => k.name === 'service_role').api_key
      const headers = { apikey: serverKey, Authorization: 'Bearer ' + serverKey }
      const path = pub + '/admin/custom-providers'
      const identifier = 'custom:' + prefix
      const created = await req(
        path,
        'POST',
        {
          provider_type: 'oauth2',
          identifier,
          name: 'Openstead Test',
          client_id: 'local-test-client',
          client_secret: 'local-test-secret',
          authorization_url: 'https://github.com/login/oauth/authorize',
          token_url: 'https://github.com/login/oauth/access_token',
          userinfo_url: 'https://api.github.com/user',
          enabled: false,
        },
        headers
      )
      assert.equal(created.status, 201, await created.clone().text())
      try {
        const listed = await req(path, 'GET', undefined, headers)
        assert.equal(listed.status, 200)
        assert.ok(
          (await listed.json()).providers.some(
            (provider: { identifier: string }) => provider.identifier === identifier
          )
        )
        const updated = await req(
          path + '/' + identifier,
          'PUT',
          { name: 'Openstead Updated' },
          headers
        )
        assert.equal(updated.status, 200, await updated.clone().text())
        assert.equal((await updated.json()).name, 'Openstead Updated')
      } finally {
        const deleted = await req(path + '/' + identifier, 'DELETE', undefined, headers)
        assert.ok(deleted.ok, await deleted.clone().text())
      }
    }
  )
  await t.test('template reset restores the default subject and content', async () => {
    await patch({
      MAILER_SUBJECTS_INVITE: 'Custom test invitation',
      MAILER_TEMPLATES_INVITE_CONTENT: '<a href="{{ .ConfirmationURL }}">Custom invite</a>',
    })
    const reset = await req(root + '/templates/invite/reset', 'POST')
    assert.equal(reset.status, 200, await reset.clone().text())
    const config = await reset.json()
    assert.equal(config.MAILER_SUBJECTS_CUSTOM_CONTENTS.MAILER_SUBJECTS_INVITE, false)
    assert.equal(config.MAILER_TEMPLATES_CUSTOM_CONTENTS.MAILER_TEMPLATES_INVITE_CONTENT, false)
  })
  await t.test('deletion removes the application user', async () => {
    assert.equal((await req(root + '/users/' + id, 'DELETE')).status, 200)
    const result = await req(`/platform/pg-meta/${f.ref}/query?name=user`, 'POST', {
      query: `select id from auth.users where id='${id}'`,
    })
    assert.deepEqual(await result.json(), [])
  })
})
