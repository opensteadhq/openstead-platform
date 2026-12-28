import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { sql } from '../src/database.ts'

const api = 'http://localhost:8083/platform'
const auth = 'http://localhost:9999'
const password = 'Openstead-Test-42!'
const prefix = 'accounts-' + randomBytes(6).toString('hex')
const created: string[] = []
// Free organizations have one seat and cannot authorize paid resources.
async function useProFixture(orgId: number) {
  const customer = 'cus_test_' + randomUUID()
  const subscription = 'sub_test_' + randomUUID()
  await sql`insert into openstead.billing_accounts(organization_id,plan,subscription_status,stripe_customer_id,subscription_id,period_start,period_end)
    values(${orgId},'pro','active',${customer},${subscription},now()-interval '1 day',now()+interval '29 days')
    on conflict(organization_id) do update set plan=excluded.plan,subscription_status=excluded.subscription_status,
    stripe_customer_id=excluded.stripe_customer_id,subscription_id=excluded.subscription_id,period_start=excluded.period_start,period_end=excluded.period_end`
}
async function request(
  path: string,
  token?: string,
  method = 'GET',
  body?: object,
  monthlyCents?: number
) {
  return fetch(api + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(monthlyCents === undefined ? {} : { 'X-Openstead-Monthly-Cents': String(monthlyCents) }),
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
}
async function messageFor(email: string, subject?: string, seen?: Set<string>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const list = await (await fetch('http://localhost:8025/api/v1/messages')).json()
    const match = list.messages.find(
      (m: { ID: string; To: { Address: string }[]; Subject: string }) =>
        !seen?.has(m.ID) &&
        m.To.some((t) => t.Address === email) &&
        (!subject || m.Subject.includes(subject))
    )
    if (match) {
      seen?.add(match.ID)
      return (await fetch('http://localhost:8025/api/v1/message/' + match.ID)).json()
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('Expected account email was not delivered')
}
async function createAccount(label: string) {
  const email = prefix + '-' + label + '@example.test'
  created.push(email)
  const registered = await request('/signup', undefined, 'POST', {
    email,
    password,
    hcaptchaToken: null,
    redirectTo: 'http://localhost:8082/new',
  })
  assert.equal(registered.status, 200)
  const preVerify = await fetch(auth + '/token?grant_type=password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  assert.equal(preVerify.status, 400, 'unverified accounts cannot sign in')
  const mail = await messageFor(email)
  const url = mail.Text.match(/http:\/\/localhost:9999\/verify[^\s<>]+/)?.[0]
  assert.ok(url, 'confirmation email includes the account verification endpoint')
  const verified = await fetch(url.replaceAll('&amp;', '&'), { redirect: 'manual' })
  assert.equal(verified.status, 303)
  const session = await login(email, password)
  return { email, ...session }
}
async function login(email: string, pass: string) {
  const response = await fetch(auth + '/token?grant_type=password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: pass }),
  })
  assert.equal(response.status, 200)
  return response.json()
}
after(async () => {
  for (const email of created) {
    const [user] = await sql`select id from auth.users where email=${email}`
    if (user) {
      await sql`delete from openstead.usage_overage_charges c using openstead.billing_accounts b
        where c.organization_id=b.organization_id and b.subscription_id like 'sub_test_%'
        and b.organization_id in (select id from openstead.organizations where slug like ${prefix + '%'})`
      await sql`delete from openstead.organizations where slug like ${prefix + '%'}`
      await sql`delete from auth.users where id=${user.id}`
    }
  }
  await sql.end()
})
test('verified accounts, organization ownership, invitation scope and logout are enforced by the servers', async () => {
  assert.equal((await request('/profile')).status, 401)
  const owner = await createAccount('owner')
  const stranger = await createAccount('stranger')
  assert.equal((await request('/profile', owner.access_token)).status, 200)
  const orgRes = await request('/organizations', owner.access_token, 'POST', {
    name: prefix,
    tier: 'tier_free',
  })
  assert.equal(orgRes.status, 201)
  const org = await orgRes.json()
  await useProFixture(org.id)
  const ownList = await (await request('/organizations', owner.access_token)).json()
  assert.ok(ownList.some((o: { slug: string }) => o.slug === org.slug))
  assert.deepEqual(await (await request('/organizations', stranger.access_token)).json(), [])
  assert.equal((await request('/organizations/' + org.slug, stranger.access_token)).status, 404)
  assert.equal(
    (
      await request('/organizations/' + org.slug, stranger.access_token, 'PATCH', {
        name: 'stolen',
      })
    ).status,
    404
  )
  assert.equal(
    (
      await request('/organizations/' + org.slug, owner.access_token, 'PATCH', {
        name: prefix + ' renamed',
      })
    ).status,
    200
  )
  const invited = await request(
    '/organizations/' + org.slug + '/members/invitations',
    owner.access_token,
    'POST',
    { emails: [stranger.email], role_id: 4 }
  )
  assert.equal(invited.status, 201)
  assert.deepEqual(
    await invited.json(),
    { succeeded: [stranger.email], failed: [] },
    'the batch response matches the original invitation dialog contract'
  )
  const invitation = await messageFor(stranger.email, 'Join your team')
  const link = invitation.Text.match(/http:\/\/localhost:8082\/join[^\s<>]+/)?.[0]
  assert.ok(link)
  const token = new URL(link).searchParams.get('token')
  assert.ok(token)
  const path = '/organizations/' + org.slug + '/members/invitations/' + token
  assert.equal(
    (await request(path, owner.access_token, 'POST')).status,
    403,
    'wrong email cannot accept invitation'
  )
  assert.equal((await request(path, stranger.access_token, 'POST')).status, 200)
  assert.equal(
    (await request(path, stranger.access_token, 'POST')).status,
    403,
    'an invitation can only be accepted once'
  )
  assert.equal((await request('/organizations/' + org.slug, stranger.access_token)).status, 200)
  assert.equal(
    (
      await request('/organizations/' + org.slug, stranger.access_token, 'PATCH', {
        name: 'stolen',
      })
    ).status,
    403
  )
  assert.equal(
    (await request('/organizations/' + org.slug, stranger.access_token, 'DELETE')).status,
    403
  )
  assert.equal(
    (
      await request(
        '/organizations/' + org.slug + '/members/invitations',
        stranger.access_token,
        'POST',
        { emails: ['victim@example.test'], role_id: 1 }
      )
    ).status,
    403,
    'read-only members cannot grant ownership'
  )
  const permissions = await (await request('/profile/permissions/v2', stranger.access_token)).json()
  assert.ok(!permissions.organizations[0].permissions.includes('members_write'))
  const profile = await (await request('/profile', owner.access_token)).json()
  assert.equal(
    (
      await request(
        `/organizations/${org.slug}/members/${profile.gotrue_id}/roles/1`,
        owner.access_token,
        'PUT',
        { name: 'Read-only', role_scoped_projects: [] }
      )
    ).status,
    409,
    'the last owner cannot demote themselves'
  )
  const memberProfile = await (await request('/profile', stranger.access_token)).json()
  const memberPath = `/organizations/${org.slug}/members/${memberProfile.gotrue_id}`
  assert.equal((await request(memberPath, owner.access_token, 'PATCH', { role_id: 2 })).status, 200)
  assert.equal(
    (await request(memberPath, stranger.access_token, 'PATCH', { role_id: 1 })).status,
    403,
    'administrators cannot promote themselves to owner'
  )
  assert.equal(
    (
      await request(
        `/organizations/${org.slug}/members/${profile.gotrue_id}/roles/1`,
        stranger.access_token,
        'DELETE'
      )
    ).status,
    403,
    'administrators cannot remove the owner'
  )
  assert.equal(
    (
      await request('/organizations/' + org.slug, stranger.access_token, 'PATCH', {
        name: 'admin takeover',
      })
    ).status,
    403
  )
  assert.equal((await request(memberPath, owner.access_token, 'PATCH', { role_id: 4 })).status, 200)
  assert.equal(
    (await request(memberPath + '/roles/4', stranger.access_token, 'DELETE')).status,
    200,
    'read-only members can leave their own organization'
  )
  assert.equal((await request('/organizations/' + org.slug, stranger.access_token)).status, 404)
  const logout = await fetch(auth + '/logout', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + stranger.access_token },
  })
  assert.equal(logout.status, 204)
  assert.equal(
    (await request('/profile', stranger.access_token)).status,
    401,
    'signout immediately revokes management access even before the JWT expires'
  )
  const fresh = await login(stranger.email, password)
  assert.equal((await request('/profile', fresh.access_token)).status, 200)
  assert.equal(
    (await request('/organizations/' + org.slug, owner.access_token, 'DELETE')).status,
    409,
    'active subscriptions prevent organization deletion'
  )
  await sql`delete from openstead.billing_accounts where organization_id=${org.id}`
  assert.equal(
    (await request('/organizations/' + org.slug, owner.access_token, 'DELETE')).status,
    200
  )
  assert.equal((await request('/organizations/' + org.slug, fresh.access_token)).status, 404)
})

test('password recovery delivers the code expected by the original wizard and changes the credential', async () => {
  const account = await createAccount('recovery')
  const requested = await request('/reset-password', undefined, 'POST', {
    email: account.email,
    hcaptchaToken: null,
    redirectTo: 'http://localhost:8082/reset-password',
  })
  assert.equal(requested.status, 200)
  const message = await messageFor(account.email, 'Reset')
  const code = message.Text.match(/\b\d{6}\b/)?.[0]
  assert.ok(code, 'the recovery email supplies the code required by the original form')
  const verify = await fetch(auth + '/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: account.email, token: code, type: 'recovery' }),
  })
  assert.equal(verify.status, 200)
  const recovered = await verify.json()
  const changedPassword = 'Recovered-Openstead-43!'
  const changed = await fetch(auth + '/user', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer ' + recovered.access_token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ password: changedPassword }),
  })
  assert.equal(changed.status, 200)
  const revokedOthers = await fetch(auth + '/logout?scope=others', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + recovered.access_token },
  })
  assert.equal(revokedOthers.status, 204)
  assert.equal(
    (await request('/profile', account.access_token)).status,
    401,
    'password recovery revokes previous browser sessions'
  )
  assert.equal(
    (await request('/profile', recovered.access_token)).status,
    200,
    'the current recovery session remains usable'
  )
  const previous = await fetch(auth + '/token?grant_type=password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: account.email, password }),
  })
  assert.equal(previous.status, 400, 'the previous password no longer authenticates')
  const fresh = await login(account.email, changedPassword)
  assert.equal((await request('/profile', fresh.access_token)).status, 200)
  const replay = await fetch(auth + '/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: account.email, token: code, type: 'recovery' }),
  })
  assert.equal(replay.status, 403, 'recovery codes cannot be replayed')
})

test('CLI exchange interoperates with upstream encryption and enforces one-use codes and revocation', async () => {
  const { createECDH, createDecipheriv, randomUUID } = await import('node:crypto')
  const owner = await createAccount('cli')
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const id = randomUUID()
  const body = {
    session_id: id,
    public_key: ecdh.getPublicKey('hex', 'uncompressed'),
    token_name: 'Integration CLI',
  }
  assert.equal((await request('/cli/login', undefined, 'POST', body)).status, 401)
  assert.equal(
    (
      await request('/cli/login', owner.access_token, 'POST', {
        ...body,
        public_key: '04' + '0'.repeat(128),
      })
    ).status,
    400
  )
  const approved = await request('/cli/login', owner.access_token, 'POST', body)
  assert.equal(approved.status, 201)
  const { nonce } = await approved.json()
  assert.equal((await request('/cli/login', owner.access_token, 'POST', body)).status, 409)
  assert.equal((await request(`/cli/login/${id}?device_code=00000000`)).status, 403)
  const exchanged = await request(`/cli/login/${id}?device_code=${nonce.slice(0, 8)}`)
  assert.equal(exchanged.status, 200)
  const payload = await exchanged.json()
  const decipher = createDecipheriv(
    'aes-256-gcm',
    ecdh.computeSecret(Buffer.from(payload.public_key, 'hex')),
    Buffer.from(payload.nonce, 'hex')
  )
  decipher.setAuthTag(Buffer.from(payload.access_token.slice(-32), 'hex'))
  const token = Buffer.concat([
    decipher.update(Buffer.from(payload.access_token.slice(0, -32), 'hex')),
    decipher.final(),
  ]).toString('utf8')
  assert.ok(token.startsWith('openstead_cli_'))
  assert.equal((await request('/profile', token)).status, 200)
  assert.equal((await request(`/cli/login/${id}?device_code=${nonce.slice(0, 8)}`)).status, 403)
  const tokens = await (await request('/profile/access-tokens', owner.access_token)).json()
  assert.equal(tokens.length, 1)
  assert.equal(tokens[0].name, 'Integration CLI')
  assert.equal(
    (await request('/profile/access-tokens/' + tokens[0].id, owner.access_token, 'DELETE')).status,
    200
  )
  assert.equal((await request('/profile', token)).status, 401)
})

test('MFA enrollment, recovery-code rotation, one-use recovery and factor removal work with real Auth', async () => {
  const { TOTP } = await import('otpauth')
  const account = await createAccount('mfa')
  async function authRequest(path: string, token: string, method = 'GET', body?: object) {
    return fetch(auth + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
  }
  const enrolled = await authRequest('/factors', account.access_token, 'POST', {
    factor_type: 'totp',
    friendly_name: 'Openstead test',
    issuer: 'Openstead',
  })
  assert.equal(enrolled.status, 200)
  const factor = await enrolled.json()
  const totp = new TOTP({ secret: factor.totp.secret })
  const challenge = await authRequest(
    `/factors/${factor.id}/challenge`,
    account.access_token,
    'POST'
  )
  assert.equal(challenge.status, 200)
  const challenged = await challenge.json()
  const verified = await authRequest(`/factors/${factor.id}/verify`, account.access_token, 'POST', {
    challenge_id: challenged.id,
    code: totp.generate(),
  })
  assert.equal(verified.status, 200)
  const high = await verified.json()
  assert.equal((await request('/profile', high.access_token)).status, 200)
  const low = await login(account.email, password)
  assert.equal(
    (await request('/profile', low.access_token)).status,
    403,
    'AAL1 cannot access management after MFA enrollment'
  )
  const passwordDenied = await authRequest('/user', low.access_token, 'PUT', {
    password: 'Blocked-password-change-44!',
  })
  assert.equal(
    passwordDenied.status,
    401,
    'password changes require MFA when a verified factor exists'
  )
  const denied = await authRequest('/factors/recovery-codes', low.access_token, 'POST')
  assert.equal(denied.status, 403, 'recovery-code creation requires MFA')
  const generated = await authRequest('/factors/recovery-codes', high.access_token, 'POST')
  assert.equal(generated.status, 200)
  const first = await generated.json()
  assert.equal(first.codes.length, 10)
  const regenerated = await authRequest(
    '/factors/recovery-codes/regenerate',
    high.access_token,
    'POST'
  )
  assert.equal(regenerated.status, 200)
  const second = await regenerated.json()
  const oldCode = await authRequest('/factors/recovery-codes/verify', low.access_token, 'POST', {
    code: first.codes[0],
  })
  assert.equal(oldCode.status, 422, 'rotation invalidates previous codes')
  const recovered = await authRequest('/factors/recovery-codes/verify', low.access_token, 'POST', {
    code: second.codes[0],
  })
  assert.equal(recovered.status, 200)
  const recoveredSession = await recovered.json()
  assert.equal((await request('/profile', recoveredSession.access_token)).status, 200)
  const fresh = await login(account.email, password)
  const replay = await authRequest('/factors/recovery-codes/verify', fresh.access_token, 'POST', {
    code: second.codes[0],
  })
  assert.equal(replay.status, 422, 'used recovery code cannot be replayed')
  const status = await authRequest('/factors/recovery-codes', recoveredSession.access_token)
  assert.equal(status.status, 200)
  assert.equal((await status.json()).remaining, 9)
  const removed = await authRequest(
    `/factors/${factor.id}`,
    recoveredSession.access_token,
    'DELETE'
  )
  assert.equal(removed.status, 200, await removed.text())
  const reset = await login(account.email, password)
  assert.equal((await request('/profile', reset.access_token)).status, 200)
})

test('expired JWTs, expired server sessions and revoked refresh tokens cannot restore access', async () => {
  const { decodeJwt, SignJWT } = await import('jose')
  const { config } = await import('../src/config.ts')
  const account = await createAccount('expiry')
  const claims = decodeJwt(account.access_token)
  const expired = await new SignJWT({ ...claims, exp: Math.floor(Date.now() / 1000) - 60 })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new TextEncoder().encode(config.AUTH_JWT_SECRET))
  assert.equal((await request('/profile', expired)).status, 401)
  const renewed = await fetch(auth + '/token?grant_type=refresh_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: account.refresh_token }),
  })
  assert.equal(renewed.status, 200)
  const session = await renewed.json()
  assert.equal((await request('/profile', session.access_token)).status, 200)
  await sql`update auth.sessions set not_after=now()-interval '1 minute' where id=${claims.session_id as string}`
  assert.equal(
    (await request('/profile', session.access_token)).status,
    401,
    'server-side expiry is enforced even for an unexpired JWT'
  )
  const fresh = await login(account.email, password)
  const loggedOut = await fetch(auth + '/logout', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + fresh.access_token },
  })
  assert.equal(loggedOut.status, 204)
  const restored = await fetch(auth + '/token?grant_type=refresh_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: fresh.refresh_token }),
  })
  assert.equal(restored.status, 400)
  assert.equal((await request('/profile', fresh.access_token)).status, 401)
})

test('F004 profile saves persist, email changes require confirmation, and audit history is account-scoped', async () => {
  const account = await createAccount('profile')
  const other = await createAccount('profile-other')
  const patch = await request('/profile', account.access_token, 'PATCH', {
    first_name: '  Ada ',
    last_name: ' Lovelace ',
    username: '  ada-dev ',
    primary_email: account.email,
  })
  assert.equal(patch.status, 200)
  const saved = await patch.json()
  assert.equal(saved.first_name, 'Ada')
  assert.equal(saved.last_name, 'Lovelace')
  assert.equal(saved.username, 'ada-dev')
  assert.equal(saved.primary_email, account.email)
  assert.equal((await (await request('/profile', account.access_token)).json()).username, 'ada-dev')
  assert.notEqual(
    (await (await request('/profile', other.access_token)).json()).username,
    'ada-dev'
  )
  assert.equal(
    (await request('/profile', account.access_token, 'PATCH', { username: '  ' })).status,
    400
  )
  const dates = new URLSearchParams({
    iso_timestamp_start: new Date(Date.now() - 3600_000).toISOString(),
    iso_timestamp_end: new Date(Date.now() + 60_000).toISOString(),
  })
  const logs = await (await request('/profile/audit?' + dates, account.access_token)).json()
  assert.ok(
    logs.result.some(
      (e: { action: { name: string } }) => e.action.name === 'account.profile_updated'
    )
  )
  assert.ok(logs.result.some((e: { action: { name: string } }) => e.action.name === 'login'))
  assert.ok(
    logs.result.every(
      (e: { actor: { user_id: string }; timestamp: number }) =>
        e.actor.user_id === account.user.id && e.timestamp > Date.now() * 900
    )
  )
  assert.ok(!JSON.stringify(logs).includes(password))
  const otherLogs = await (await request('/profile/audit?' + dates, other.access_token)).json()
  assert.ok(
    !otherLogs.result.some(
      (e: { actor: { user_id: string } }) => e.actor.user_id === account.user.id
    )
  )
  assert.equal((await request('/profile/audit?' + dates)).status, 401)
  assert.equal(
    (
      await request(
        '/profile/audit?iso_timestamp_start=bad&iso_timestamp_end=bad',
        account.access_token
      )
    ).status,
    400
  )
  const future = new URLSearchParams({
    iso_timestamp_start: new Date(Date.now() + 600_000).toISOString(),
    iso_timestamp_end: new Date(Date.now() + 660_000).toISOString(),
  })
  assert.deepEqual(
    (await (await request('/profile/audit?' + future, account.access_token)).json()).result,
    []
  )
  const changedEmail = prefix + '-changed@example.test'
  created.push(changedEmail)
  assert.equal(
    (
      await request('/update-email', account.access_token, 'PUT', {
        newEmail: changedEmail,
        hcaptchaToken: null,
      })
    ).status,
    200
  )
  assert.equal(
    (await (await request('/profile', account.access_token)).json()).primary_email,
    account.email,
    'unconfirmed email is never made primary'
  )
  for (const address of [account.email, changedEmail]) {
    const mail = await messageFor(address, 'Confirm your new email address')
    const link = mail.Text.match(/http:\/\/localhost:9999\/verify[^\s<>]+/)?.[0]
    assert.ok(link)
    assert.equal((await fetch(link.replaceAll('&amp;', '&'), { redirect: 'manual' })).status, 303)
    if (address === account.email)
      assert.equal(
        (await (await request('/profile', account.access_token)).json()).primary_email,
        account.email,
        'the original address stays primary until both confirmations complete'
      )
  }
  const changedSession = await login(changedEmail, password)
  assert.equal(
    (await (await request('/profile', changedSession.access_token)).json()).primary_email,
    changedEmail
  )
})

test('F004 deletion requests are durable and idempotent, protect organizations, and revoke deleted accounts', async () => {
  const { runAccountMaintenance } = await import('../src/account-deletion.ts')
  const account = await createAccount('delete')
  const survivor = await createAccount('delete-survivor')
  const payload = {
    category: 'Account_deletion',
    subject: 'Account Deletion Request',
    message: 'I want to delete my account.',
  }
  assert.equal((await request('/feedback/send', undefined, 'POST', payload)).status, 401)
  const organization = await (
    await request('/organizations', account.access_token, 'POST', {
      name: prefix + '-delete',
      tier: 'tier_free',
    })
  ).json()
  assert.equal((await request('/feedback/send', account.access_token, 'POST', payload)).status, 409)
  assert.equal(
    (await request('/organizations/' + organization.slug, account.access_token, 'DELETE')).status,
    200
  )
  const token = await (
    await request('/profile/access-tokens', account.access_token, 'POST', { name: 'deletion-test' })
  ).json()
  assert.equal((await request('/feedback/send', token.token, 'POST', payload)).status, 403)
  const responses = await Promise.all([
    request('/feedback/send', account.access_token, 'POST', payload),
    request('/feedback/send', account.access_token, 'POST', payload),
  ])
  assert.ok(responses.every((r) => r.status === 200))
  const [pending] =
    await sql`select count(*)::int as count from openstead.account_deletion_requests where user_id=${account.user.id}`
  assert.equal(pending.count, 1)
  await runAccountMaintenance()
  assert.equal(
    (await request('/profile', account.access_token)).status,
    200,
    'request does not delete before its due date'
  )
  await messageFor(account.email, 'account deletion requested')
  await sql`insert into auth.flow_state(id,user_id,provider_type,authentication_method) values(gen_random_uuid(),${account.user.id},'github','oauth')`
  await sql`update openstead.account_deletion_requests set execute_after=now() where user_id=${account.user.id}`
  await runAccountMaintenance()
  assert.equal((await request('/profile', account.access_token)).status, 401)
  assert.equal((await request('/profile', token.token)).status, 401)
  const refresh = await fetch(auth + '/token?grant_type=refresh_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: account.refresh_token }),
  })
  assert.equal(refresh.status, 400)
  assert.equal((await request('/profile', survivor.access_token)).status, 200)
  await messageFor(account.email, 'account deleted')
  assert.equal((await sql`select id from auth.users where id=${account.user.id}`).length, 0)
  assert.equal(
    (await sql`select id from auth.flow_state where user_id=${account.user.id}`).length,
    0
  )
  assert.equal(
    (await sql`select id from auth.refresh_tokens where user_id=${account.user.id}`).length,
    0
  )
  assert.equal(
    (await sql`select id from openstead.access_tokens where user_id=${account.user.id}`).length,
    0
  )
  assert.equal(
    (await sql`select id from auth.audit_log_entries where payload->>'actor_id'=${account.user.id}`)
      .length,
    0
  )

  assert.equal(
    (await request('/feedback/send', survivor.access_token, 'POST', payload)).status,
    200
  )
  await request('/organizations', survivor.access_token, 'POST', {
    name: prefix + '-survives',
    tier: 'tier_free',
  })
  await sql`update openstead.account_deletion_requests set execute_after=now() where user_id=${survivor.user.id}`
  await runAccountMaintenance()
  assert.equal(
    (await request('/profile', survivor.access_token)).status,
    200,
    'joining an organization cancels pending deletion'
  )
  assert.equal(
    (
      await sql`select user_id from openstead.account_deletion_requests where user_id=${survivor.user.id}`
    ).length,
    0
  )
  await messageFor(survivor.email, 'deletion cancelled')
})

test('F004 changing a configured password requires its current value', async () => {
  const account = await createAccount('current-password')
  const change = (current?: string) =>
    fetch(auth + '/user', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + account.access_token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        password: 'Openstead-Changed-43!',
        ...(current ? { current_password: current } : {}),
      }),
    })
  assert.equal((await change()).ok, false, 'a session alone cannot change an existing password')
  assert.equal((await change('Wrong-Password-42!')).ok, false)
  assert.equal((await change(password)).status, 200)
  const updated = await login(account.email, 'Openstead-Changed-43!')
  assert.equal((await request('/profile', updated.access_token)).status, 200)
})

test('OAuth password setup creates a verified email backup that survives provider unlink, including legacy accounts', async () => {
  const { migrate } = await import('../src/database.ts')
  const fixture = async (label: string, keepPassword: boolean) => {
    const account = await createAccount(label)
    await sql.begin(async (tx) => {
      await tx`delete from auth.identities where user_id=${account.user.id}`
      await tx`insert into auth.identities(id,user_id,provider_id,provider,identity_data,created_at,updated_at)
        values(gen_random_uuid(),${account.user.id},${account.user.id},'google',${sql.json({ sub: account.user.id, email: account.email, email_verified: true })},now(),now())`
      await tx`update auth.users set raw_app_meta_data='{"provider":"google","providers":["google"]}'::jsonb where id=${account.user.id}`
      if (!keepPassword)
        await tx`update auth.users set encrypted_password=null where id=${account.user.id}`
    })
    return account
  }
  const account = await fixture('oauth-password', false)
  const update = await fetch(auth + '/user', {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer ' + account.access_token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ password }),
  })
  assert.equal(update.status, 200)
  const user = await update.json()
  assert.deepEqual(user.identities.map((i: { provider: string }) => i.provider).sort(), [
    'email',
    'google',
  ])
  const provider = user.identities.find((i: { provider: string }) => i.provider === 'google')
  const unlinked = await fetch(auth + '/user/identities/' + provider.identity_id, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + account.access_token },
  })
  assert.equal(unlinked.status, 200)
  assert.equal(
    (await request('/profile', (await login(account.email, password)).access_token)).status,
    200
  )

  const legacy = await fixture('oauth-legacy-password', true)
  const unverified = await fixture('oauth-unverified-password', true)
  await sql`update auth.users set email_confirmed_at=null where id=${unverified.user.id}`
  await migrate()
  await migrate()
  const identities =
    await sql`select provider from auth.identities where user_id=${legacy.user.id} order by provider`
  assert.deepEqual(
    identities.map((i) => i.provider),
    ['email', 'google']
  )
  assert.equal(
    (
      await sql`select id from auth.identities where user_id=${unverified.user.id} and provider='email'`
    ).length,
    0
  )
  const [metadata] =
    await sql`select raw_app_meta_data->'providers' as providers from auth.users where id=${legacy.user.id}`
  assert.deepEqual(metadata.providers, ['email', 'google'])
})

test('F005 scoped tokens enforce resources, permissions, current roles, expiry, revocation and one-time disclosure', async () => {
  const owner = await createAccount('scoped-owner')
  const other = await createAccount('scoped-other')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-scope-a',
      tier: 'tier_free',
    })
  ).json()
  const second = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-scope-b',
      tier: 'tier_free',
    })
  ).json()
  const foreign = await (
    await request('/organizations', other.access_token, 'POST', {
      name: prefix + '-scope-foreign',
      tier: 'tier_free',
    })
  ).json()
  const issue = async (body: object) =>
    request('/profile/scoped-access-tokens', owner.access_token, 'POST', body)
  const res = await issue({
    name: 'read selected',
    organization_slugs: [org.slug],
    permissions: ['organizations_read', 'members_read'],
  })
  assert.equal(res.status, 201)
  const createdToken = await res.json()
  assert.ok(createdToken.token.startsWith('openstead_pat_'))
  assert.equal(createdToken.expires_at, null)
  const list = await (await request('/profile/scoped-access-tokens', owner.access_token)).json()
  assert.ok(!JSON.stringify(list).includes(createdToken.token))
  assert.ok(list.tokens.some((t: { id: string }) => t.id === createdToken.id))
  const detail = await (
    await request('/profile/scoped-access-tokens/' + createdToken.id, owner.access_token)
  ).json()
  assert.equal(detail.scope, 'organization')
  assert.deepEqual(detail.organization_slugs, [org.slug])
  assert.equal(detail.token, undefined)
  assert.equal(
    (await request('/profile/scoped-access-tokens/' + createdToken.id, other.access_token)).status,
    404
  )
  assert.equal(
    (
      await request(
        '/profile/scoped-access-tokens/' + createdToken.id,
        other.access_token,
        'DELETE'
      )
    ).status,
    404
  )
  const visible = await (await request('/organizations', createdToken.token)).json()
  assert.deepEqual(
    visible.map((o: { slug: string }) => o.slug),
    [org.slug]
  )
  assert.equal(
    (await request('/organizations/' + org.slug + '/members', createdToken.token)).status,
    200
  )
  assert.equal(
    (await request('/organizations/' + second.slug + '/members', createdToken.token)).status,
    404
  )
  assert.equal(
    (await request('/organizations/' + foreign.slug + '/members', createdToken.token)).status,
    404
  )
  assert.equal(
    (
      await request('/organizations/' + org.slug, createdToken.token, 'PATCH', {
        name: 'forbidden',
      })
    ).status,
    403
  )
  assert.equal((await request('/profile', createdToken.token)).status, 403)
  assert.equal(
    (await request('/profile/access-tokens', createdToken.token, 'POST', { name: 'escalation' }))
      .status,
    403
  )
  assert.equal(
    (
      await request('/profile/scoped-access-tokens', createdToken.token, 'POST', {
        name: 'escalation',
        permissions: ['organizations_read'],
      })
    ).status,
    403
  )
  assert.equal((await request('/cli/login', createdToken.token, 'POST', {})).status, 403)
  const used = await (
    await request('/profile/scoped-access-tokens/' + createdToken.id, owner.access_token)
  ).json()
  assert.ok(used.last_used_at)
  assert.equal(
    (
      await issue({
        name: 'foreign',
        organization_slugs: [foreign.slug],
        permissions: ['members_read'],
      })
    ).status,
    404
  )
  assert.equal((await issue({ name: 'unknown', permissions: ['not_a_scope'] })).status, 400)
  assert.equal(
    (
      await issue({
        name: 'expired',
        permissions: ['organizations_read'],
        expires_at: new Date(Date.now() - 1000).toISOString(),
      })
    ).status,
    400
  )
  assert.equal(
    (await issue({ name: 'project', project_refs: ['imaginary'], permissions: ['database_read'] }))
      .status,
    400
  )
  const write = await (
    await issue({
      name: 'write',
      organization_slugs: [org.slug],
      permissions: ['organization_admin_write'],
    })
  ).json()
  assert.equal(
    (
      await request('/organizations/' + org.slug, write.token, 'PATCH', {
        name: prefix + ' renamed',
      })
    ).status,
    200
  )
  await sql`update openstead.memberships set role='readonly' where user_id=${owner.user.id} and organization_id=(select id from openstead.organizations where slug=${org.slug})`
  assert.equal(
    (await request('/organizations/' + org.slug, write.token, 'PATCH', { name: 'forbidden' }))
      .status,
    403
  )
  const limitedWrite = await (
    await issue({ name: 'limited', organization_slugs: [org.slug], permissions: ['members_write'] })
  ).json()
  assert.equal(
    (
      await request(
        '/organizations/' + org.slug + '/members/invitations',
        limitedWrite.token,
        'POST',
        { emails: [other.email], role_id: 4 }
      )
    ).status,
    403
  )
  await sql`delete from openstead.memberships where user_id=${owner.user.id} and organization_id=(select id from openstead.organizations where slug=${org.slug})`
  assert.equal(
    (await request('/organizations/' + org.slug + '/members', createdToken.token)).status,
    404
  )
  assert.deepEqual(await (await request('/organizations', createdToken.token)).json(), [])
  const [stored] =
    await sql`select token_hash from openstead.scoped_access_tokens where id=${createdToken.id}`
  assert.notEqual(stored.token_hash, createdToken.token)
  assert.equal(
    (
      await request(
        '/profile/scoped-access-tokens/' + createdToken.id,
        owner.access_token,
        'DELETE'
      )
    ).status,
    200
  )
  assert.equal((await request('/organizations', createdToken.token)).status, 401)
  const expiring = await (
    await issue({
      name: 'expires',
      permissions: ['organizations_read'],
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    })
  ).json()
  await sql`update openstead.scoped_access_tokens set expires_at=now()-interval '1 second' where id=${expiring.id}`
  assert.equal((await request('/organizations', expiring.token)).status, 401)
  const accountScoped = await (
    await issue({
      name: 'account directory',
      permissions: ['organizations_read', 'organizations_create'],
    })
  ).json()
  assert.equal(
    (
      await request('/organizations', accountScoped.token, 'POST', {
        name: prefix + '-token-created',
        tier: 'tier_free',
      })
    ).status,
    201
  )
  assert.equal((await request('/profile/audit-login', accountScoped.token, 'POST')).status, 403)
  const allScopes = (await import('../src/token-scopes.ts')).tokenScopes
  const preset = await issue({
    name: 'full catalog',
    organization_slugs: [second.slug],
    permissions: allScopes,
  })
  assert.equal(
    preset.status,
    201,
    'the original Full access preset is accepted while unimplemented operations stay denied'
  )
  const catalogToken = await preset.json()
  assert.equal((await request('/organizations/' + second.slug, catalogToken.token)).status, 200)
  assert.equal(
    (
      await request(
        '/profile/scoped-access-tokens/' + catalogToken.id,
        catalogToken.token,
        'DELETE'
      )
    ).status,
    403
  )
  const classic = await (
    await request('/profile/access-tokens', owner.access_token, 'POST', { name: 'classic' })
  ).json()
  assert.equal(classic.expires_at, null)
  assert.equal((await request('/organizations', classic.token)).status, 200)
  await request('/profile/access-tokens/' + classic.id, owner.access_token, 'DELETE')
  assert.equal((await request('/organizations', classic.token)).status, 401)
})

test('F006 organization lifecycle and ownership handoff preserve isolation and a remaining owner', async () => {
  const owner = await createAccount('lifecycle-owner')
  const next = await createAccount('lifecycle-next')
  const stranger = await createAccount('lifecycle-stranger')
  const create = () =>
    request('/organizations', owner.access_token, 'POST', {
      name: prefix + ' lifecycle',
      tier: 'tier_free',
    })
  const org = await (await create()).json()
  const second = await (await create()).json()
  assert.notEqual(org.slug, second.slug, 'duplicate names have distinct organization identities')
  const [record] = await sql`select id from openstead.organizations where slug=${org.slug}`
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${record.id},${next.user.id},'developer')`
  assert.equal(
    (
      await request('/organizations/' + org.slug, owner.access_token, 'PATCH', {
        name: '  ' + prefix + ' renamed  ',
      })
    ).status,
    200
  )
  assert.equal(
    (await (await request('/organizations/' + org.slug, owner.access_token)).json()).name,
    prefix + ' renamed'
  )
  assert.equal((await request('/organizations/' + org.slug, stranger.access_token)).status, 404)
  assert.equal(
    (await request('/organizations/' + org.slug, next.access_token, 'DELETE')).status,
    403
  )
  assert.equal(
    (await request('/organizations/' + org.slug, owner.access_token, 'PATCH', { name: '   ' }))
      .status,
    400
  )
  const rolePath = '/organizations/' + org.slug + '/members/' + next.user.id + '/roles/3'
  assert.equal(
    (
      await request(rolePath, owner.access_token, 'PUT', {
        name: 'Owner',
        role_scoped_projects: [],
      })
    ).status,
    200
  )
  assert.equal(
    (
      await request(
        '/organizations/' + org.slug + '/members/' + owner.user.id + '/roles/1',
        owner.access_token,
        'PUT',
        { name: 'Developer', role_scoped_projects: [] }
      )
    ).status,
    200
  )
  assert.equal(
    (
      await request('/organizations/' + org.slug, owner.access_token, 'PATCH', {
        name: 'forbidden',
      })
    ).status,
    403
  )
  assert.equal(
    (
      await request(
        '/organizations/' + org.slug + '/members/' + next.user.id + '/roles/1',
        next.access_token,
        'PUT',
        { name: 'Developer', role_scoped_projects: [] }
      )
    ).status,
    409
  )
  assert.equal(
    (
      await request('/organizations/' + org.slug, next.access_token, 'PATCH', {
        name: prefix + ' transferred',
      })
    ).status,
    200
  )
  assert.equal(
    (await request('/organizations/' + org.slug, next.access_token, 'DELETE')).status,
    200
  )
  assert.equal((await request('/organizations/' + org.slug, next.access_token)).status, 404)
  assert.equal((await request('/organizations/' + second.slug, owner.access_token)).status, 200)
  assert.ok(
    !(await (await request('/organizations', owner.access_token)).json()).some(
      (o: { slug: string }) => o.slug === org.slug
    )
  )
  const [members] =
    await sql`select count(*)::int as count from openstead.memberships where organization_id=${record.id}`
  assert.equal(members.count, 0)
  const [audit] =
    await sql`select count(*)::int as count from openstead.audit_events where user_id=${next.user.id} and action='organization.deleted'`
  assert.equal(audit.count, 1)
})

test('F007 invitations rotate on resend, cancel and expire safely, and original member removal revokes access', async () => {
  const owner = await createAccount('team-owner')
  const member = await createAccount('team-member')
  const stranger = await createAccount('team-stranger')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + ' team',
      tier: 'tier_free',
    })
  ).json()
  await useProFixture(org.id)
  const base = '/organizations/' + org.slug + '/members'
  const invite = () =>
    request(base + '/invitations', owner.access_token, 'POST', {
      emails: [member.email],
      role_id: 3,
    })
  assert.equal((await invite()).status, 201)
  const seenInvitations = new Set<string>()
  const firstMail = await messageFor(member.email, 'Join your team', seenInvitations)
  const firstURL = new URL(firstMail.Text.match(/http:\/\/localhost:8082\/join[^\s<>]+/)[0])
  const first = firstURL.searchParams.get('token')!
  assert.equal((await invite()).status, 201)
  const newMail = await messageFor(member.email, 'Join your team', seenInvitations)
  const second = new URL(
    newMail.Text.match(/http:\/\/localhost:8082\/join[^\s<>]+/)[0]
  ).searchParams.get('token')!
  assert.notEqual(first, second)
  assert.equal(
    (await request(base + '/invitations/' + first, member.access_token, 'POST')).status,
    403
  )
  assert.equal(
    (await request(base + '/invitations/' + second, stranger.access_token, 'POST')).status,
    403
  )
  const list = await (await request(base + '/invitations', owner.access_token)).json()
  assert.equal(list.invitations.length, 1)
  assert.equal(
    (await request(base + '/invitations/' + list.invitations[0].id, owner.access_token, 'DELETE'))
      .status,
    200
  )
  assert.equal(
    (await request(base + '/invitations/' + second, member.access_token, 'POST')).status,
    403
  )
  await invite()
  const thirdMail = await messageFor(member.email, 'Join your team', seenInvitations)
  const third = new URL(
    thirdMail.Text.match(/http:\/\/localhost:8082\/join[^\s<>]+/)[0]
  ).searchParams.get('token')!
  await sql`update openstead.invitations set expires_at=now()-interval '1 second' where email=${member.email} and organization_id=(select id from openstead.organizations where slug=${org.slug})`
  assert.equal(
    (await request(base + '/invitations/' + third, member.access_token, 'POST')).status,
    403
  )
  await invite()
  const fourthMail = await messageFor(member.email, 'Join your team', seenInvitations)
  const fourth = new URL(
    fourthMail.Text.match(/http:\/\/localhost:8082\/join[^\s<>]+/)[0]
  ).searchParams.get('token')!
  assert.equal(
    (await request(base + '/invitations/' + fourth, member.access_token, 'POST')).status,
    200
  )
  assert.equal(
    (await request(base + '/invitations/' + fourth, member.access_token, 'POST')).status,
    403
  )
  assert.equal(
    (await request(base + '/' + owner.user.id, member.access_token, 'DELETE')).status,
    403
  )
  assert.equal(
    (await request(base + '/' + owner.user.id, owner.access_token, 'DELETE')).status,
    409
  )
  assert.equal(
    (
      await request(base + '/' + member.user.id, owner.access_token, 'PATCH', {
        role_id: 4,
        role_scoped_projects: [],
      })
    ).status,
    200
  )
  assert.equal(
    (
      await request(base + '/invitations', member.access_token, 'POST', {
        emails: [stranger.email],
        role_id: 1,
      })
    ).status,
    403
  )
  assert.equal(
    (await request(base + '/' + member.user.id, owner.access_token, 'DELETE')).status,
    200
  )
  assert.equal((await request('/organizations/' + org.slug, member.access_token)).status, 404)
  assert.equal(
    (await request(base + '/' + member.user.id, owner.access_token, 'DELETE')).status,
    404
  )
  assert.equal(
    (
      await request(base + '/invitations', owner.access_token, 'POST', {
        emails: [member.email],
        role_id: 3,
        role_scoped_projects: ['fake-project'],
      })
    ).status,
    400
  )
})

test('organization MFA policy persists and blocks unverified members and machine tokens', async () => {
  const { TOTP } = await import('otpauth')
  const owner = await createAccount('org-security-owner')
  const member = await createAccount('org-security-member')
  const outsider = await createAccount('org-security-outsider')
  const createdOrg = await request('/organizations', owner.access_token, 'POST', {
    name: prefix + '-security',
    tier: 'tier_free',
  })
  assert.equal(createdOrg.status, 201)
  const org = await createdOrg.json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${member.user.id},'readonly')`
  const ownerPermissions = await (
    await request('/profile/permissions/v2', owner.access_token)
  ).json()
  const memberPermissions = await (
    await request('/profile/permissions/v2', member.access_token)
  ).json()
  assert.ok(
    ownerPermissions.organizations
      .find((o: { slug: string }) => o.slug === org.slug)
      .permissions.includes('organization_config_write')
  )
  assert.ok(
    memberPermissions.organizations
      .find((o: { slug: string }) => o.slug === org.slug)
      .permissions.includes('organization_config_read')
  )
  assert.ok(
    !memberPermissions.organizations
      .find((o: { slug: string }) => o.slug === org.slug)
      .permissions.includes('organization_config_write')
  )
  const policy = `/organizations/${org.slug}/members/mfa/enforcement`
  assert.deepEqual(await (await request(policy, owner.access_token)).json(), { enforced: false })
  assert.equal((await request(policy, outsider.access_token)).status, 404)
  assert.equal(
    (await request(policy, member.access_token, 'PATCH', { enforced: true })).status,
    403
  )
  assert.equal(
    (await request(policy, owner.access_token, 'PATCH', { enforced: 'yes' })).status,
    400
  )
  assert.equal(
    (await request(policy, owner.access_token, 'PATCH', { enforced: true })).status,
    403,
    'owner must first enable personal MFA'
  )
  const classicResponse = await request('/profile/access-tokens', owner.access_token, 'POST', {
    name: 'security-test',
  })
  assert.equal(classicResponse.status, 201)
  const classic = await classicResponse.json()
  async function verifyMfa(account: { access_token: string }) {
    const call = async (path: string, body: object) =>
      fetch(auth + path, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${account.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
    const enrolled = await call('/factors', {
      factor_type: 'totp',
      friendly_name: 'Organization security test',
      issuer: 'Openstead',
    })
    assert.equal(enrolled.status, 200)
    const factor = await enrolled.json()
    const challenged = await call(`/factors/${factor.id}/challenge`, {})
    const challenge = await challenged.json()
    const verified = await call(`/factors/${factor.id}/verify`, {
      challenge_id: challenge.id,
      code: new TOTP({ secret: factor.totp.secret }).generate(),
    })
    assert.equal(verified.status, 200)
    return verified.json()
  }
  const high = await verifyMfa(owner)
  assert.equal((await request(policy, high.access_token, 'PATCH', { enforced: true })).status, 200)
  assert.deepEqual(await (await request(policy, high.access_token)).json(), { enforced: true })
  assert.equal(
    (await (await request(`/organizations/${org.slug}`, member.access_token)).json())
      .organization_requires_mfa,
    true
  )
  const listed = await (await request('/organizations', member.access_token)).json()
  assert.equal(
    listed.find((o: { slug: string }) => o.slug === org.slug).organization_requires_mfa,
    true
  )
  for (const path of [
    policy,
    `/organizations/${org.slug}/members`,
    `/organizations/${org.slug}/projects`,
    `/organizations/${org.slug}/entitlements`,
  ]) {
    assert.equal((await request(path, member.access_token)).status, 403, path + ' enforces MFA')
    assert.equal(
      (await request(path, classic.token)).status,
      403,
      'classic tokens cannot bypass MFA'
    )
  }
  assert.equal(
    (await request('/profile', member.access_token)).status,
    200,
    'blocked members can still reach account security'
  )
  assert.equal((await request(`/organizations/${org.slug}/members`, high.access_token)).status, 200)
  const memberHigh = await verifyMfa(member)
  assert.equal(
    (await request(`/organizations/${org.slug}/members`, memberHigh.access_token)).status,
    200,
    'verified member regains access'
  )
  assert.equal(
    (await request(policy, memberHigh.access_token, 'PATCH', { enforced: false })).status,
    403,
    'MFA does not grant policy-write permission'
  )
  assert.equal((await request(policy, high.access_token, 'PATCH', { enforced: false })).status, 200)
  assert.deepEqual(await (await request(policy, high.access_token)).json(), { enforced: false })
  const events =
    await sql`select action from openstead.audit_events where organization_id=${org.id} and action in ('organization.mfa_enforced','organization.mfa_unenforced') order by id`
  assert.deepEqual(
    events.map((e) => e.action),
    ['organization.mfa_enforced', 'organization.mfa_unenforced']
  )
})

test('F010 application registration, PKCE consent, refresh, secret rotation and revocation enforce real boundaries', async () => {
  const { createHash } = await import('node:crypto')
  const owner = await createAccount('oauth-owner')
  const outsider = await createAccount('oauth-outsider')
  const reader = await createAccount('oauth-reader')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-oauth',
      tier: 'tier_free',
    })
  ).json()
  const other = await (
    await request('/organizations', outsider.access_token, 'POST', {
      name: prefix + '-oauth-other',
      tier: 'tier_free',
    })
  ).json()
  const path = `/organizations/${org.slug}/oauth/apps`
  const body = {
    name: 'Openstead OAuth Test',
    website: 'https://example.test',
    redirect_uris: ['http://localhost:8084/callback'],
    scopes: ['organizations:read'],
  }
  assert.equal((await request(path, outsider.access_token, 'POST', body)).status, 404)
  assert.equal(
    (
      await request(path, owner.access_token, 'POST', {
        ...body,
        redirect_uris: ['javascript:alert(1)'],
      })
    ).status,
    400
  )
  assert.equal(
    (await request(path, owner.access_token, 'POST', { ...body, scopes: ['owner:*'] })).status,
    400
  )
  const createdApp = await request(path, owner.access_token, 'POST', body)
  assert.equal(createdApp.status, 201, await createdApp.clone().text())
  const app = await createdApp.json()
  assert.ok(app.client_secret.startsWith('openstead_secret_'))
  const list = await (await request(path + '?type=published', owner.access_token)).json()
  assert.equal(list.length, 1)
  assert.ok(!JSON.stringify(list).includes(app.client_secret))
  const appPath = path + '/' + app.id
  assert.equal(
    (
      await request(
        `/organizations/${other.slug}/oauth/apps/${app.id}`,
        outsider.access_token,
        'DELETE'
      )
    ).status,
    404
  )
  const secretsPath = appPath + '/client-secrets'
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  assert.equal((await request(path + '?type=published', reader.access_token)).status, 200)
  assert.equal((await request(path, reader.access_token, 'POST', body)).status, 403)
  assert.equal((await request(appPath, reader.access_token, 'PUT', body)).status, 403)
  assert.equal((await request(appPath, reader.access_token, 'DELETE')).status, 403)
  assert.equal((await request(secretsPath, reader.access_token)).status, 403)

  const secrets = await (await request(secretsPath, owner.access_token)).json()
  assert.equal(secrets.client_secrets.length, 1)
  assert.equal(
    (await request(secretsPath + '/' + secrets.client_secrets[0].id, owner.access_token, 'DELETE'))
      .status,
    409,
    'the last client secret requires a replacement first'
  )
  assert.ok(!JSON.stringify(secrets).includes(app.client_secret))
  const [stored] =
    await sql`select secret_hash from openstead.oauth_client_secrets where app_id=${app.id}`
  assert.notEqual(stored.secret_hash, app.client_secret)

  async function start(overrides: Record<string, string> = {}) {
    const verifier = randomBytes(32).toString('base64url')
    const url = new URL('http://localhost:8083/v1/oauth/authorize')
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: app.client_id,
      redirect_uri: body.redirect_uris[0],
      scope: 'organizations:read',
      state: randomBytes(16).toString('hex'),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      ...overrides,
    }).toString()
    const response = await fetch(url, { redirect: 'manual' })
    return {
      response,
      verifier,
      state: url.searchParams.get('state'),
      id: response.headers.get('location')
        ? new URL(response.headers.get('location')!).searchParams.get('auth_id')!
        : '',
    }
  }
  async function exchange(payload: Record<string, string>, secret = app.client_secret) {
    return fetch('http://localhost:8083/v1/oauth/token', {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(app.client_id + ':' + secret).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams(payload),
    })
  }
  async function approve() {
    const s = await start()
    assert.equal(s.response.status, 302)
    assert.equal((await request('/oauth/authorizations/' + s.id, owner.access_token)).status, 200)
    assert.equal(
      (await request('/oauth/authorizations/' + s.id, outsider.access_token)).status,
      404,
      'consent binds to the account which opened it'
    )
    const approved = await request(
      `/organizations/${org.slug}/oauth/authorizations/${s.id}`,
      owner.access_token,
      'POST',
      {}
    )
    assert.equal(approved.status, 200, await approved.clone().text())
    const redirect = new URL((await approved.json()).url)
    assert.equal(redirect.searchParams.get('state'), s.state)
    return { ...s, code: redirect.searchParams.get('code')! }
  }
  assert.equal(
    (await start({ redirect_uri: 'https://attacker.test/callback' })).response.status,
    400
  )
  assert.equal((await start({ code_challenge_method: 'plain' })).response.status, 400)
  assert.equal((await start({ scope: 'organizations:write' })).response.status, 400)
  const denied = await start()
  await request('/oauth/authorizations/' + denied.id, owner.access_token)
  assert.equal(
    (
      await request(
        `/organizations/${org.slug}/oauth/authorizations/${denied.id}`,
        owner.access_token,
        'DELETE'
      )
    ).status,
    200
  )
  assert.equal(
    (
      await request(
        `/organizations/${org.slug}/oauth/authorizations/${denied.id}`,
        owner.access_token,
        'POST',
        {}
      )
    ).status,
    409
  )
  const expired = await start()
  await sql`update openstead.oauth_requests set expires_at=now()-interval '1 second' where id=${expired.id}`
  assert.equal(
    (await request('/oauth/authorizations/' + expired.id, owner.access_token)).status,
    404
  )
  const approved = await approve()
  const codeBody = {
    grant_type: 'authorization_code',
    code: approved.code,
    code_verifier: approved.verifier,
    redirect_uri: body.redirect_uris[0],
  }
  assert.equal(
    (await exchange({ ...codeBody, code_verifier: randomBytes(32).toString('base64url') })).status,
    400
  )
  assert.equal((await exchange(codeBody, 'wrong-secret')).status, 401)
  const exchanged = await exchange(codeBody)
  assert.equal(exchanged.status, 200, await exchanged.clone().text())
  const token = await exchanged.json()
  assert.equal((await exchange(codeBody)).status, 400, 'authorization code is single-use')
  assert.equal(
    (await request(`/organizations/${org.slug}/members`, token.access_token)).status,
    200
  )
  assert.equal(
    (await request(`/organizations/${other.slug}/members`, token.access_token)).status,
    404
  )
  assert.equal(
    (
      await request(`/organizations/${org.slug}`, token.access_token, 'PATCH', {
        name: 'not allowed',
      })
    ).status,
    403
  )
  assert.equal(
    (await request(path, token.access_token, 'POST', body)).status,
    403,
    'delegated token cannot register another application'
  )
  const rotatedResponse = await exchange({
    grant_type: 'refresh_token',
    refresh_token: token.refresh_token,
  })
  assert.equal(rotatedResponse.status, 200)
  const rotated = await rotatedResponse.json()
  assert.equal(
    (await request(`/organizations/${org.slug}/members`, token.access_token)).status,
    401,
    'rotation revokes old access token'
  )
  assert.equal(
    (await request(`/organizations/${org.slug}/members`, rotated.access_token)).status,
    200
  )
  assert.equal(
    (await exchange({ grant_type: 'refresh_token', refresh_token: token.refresh_token })).status,
    400
  )
  assert.equal(
    (await request(`/organizations/${org.slug}/members`, rotated.access_token)).status,
    401,
    'refresh replay revokes entire token family'
  )
  const second = await approve()
  const secondTokens = await (
    await exchange({ ...codeBody, code: second.code, code_verifier: second.verifier })
  ).json()
  const authorized = await (await request(path + '?type=authorized', owner.access_token)).json()
  assert.equal(authorized.length, 1)
  assert.equal(
    (await request(path + '/' + authorized[0].id + '/revoke', outsider.access_token, 'POST'))
      .status,
    404
  )
  assert.equal(
    (await request(path + '/' + authorized[0].id + '/revoke', owner.access_token, 'POST')).status,
    200
  )
  assert.equal(
    (await request(`/organizations/${org.slug}/members`, secondTokens.access_token)).status,
    401
  )
  assert.equal(
    (await exchange({ grant_type: 'refresh_token', refresh_token: secondTokens.refresh_token }))
      .status,
    400
  )
  const newSecretResponse = await request(secretsPath, owner.access_token, 'POST')
  assert.equal(newSecretResponse.status, 201)
  const newSecret = await newSecretResponse.json()
  assert.equal(
    (await request(secretsPath + '/' + secrets.client_secrets[0].id, owner.access_token, 'DELETE'))
      .status,
    204
  )
  const third = await approve()
  const thirdCode = { ...codeBody, code: third.code, code_verifier: third.verifier }
  assert.equal((await exchange(thirdCode)).status, 401, 'deleted secret cannot exchange codes')
  const thirdToken = await (await exchange(thirdCode, newSecret.client_secret)).json()
  assert.equal(
    (await request(`/organizations/${org.slug}/members`, thirdToken.access_token)).status,
    200
  )
  assert.equal(
    (
      await request(appPath, owner.access_token, 'PUT', {
        ...body,
        name: 'Updated OAuth App',
        scopes: ['organizations:read', 'organizations:write'],
      })
    ).status,
    200
  )
  assert.equal(
    (await request(`/organizations/${org.slug}/members`, thirdToken.access_token)).status,
    401,
    'permission changes require new consent'
  )
  const fourth = await approve()
  const fourthToken = await (
    await exchange(
      { ...codeBody, code: fourth.code, code_verifier: fourth.verifier },
      newSecret.client_secret
    )
  ).json()
  assert.equal(
    (await request(`/organizations/${org.slug}/members`, fourthToken.access_token)).status,
    200
  )
  assert.equal((await request(appPath, owner.access_token, 'DELETE')).status, 200)
  assert.equal(
    (await request(`/organizations/${org.slug}/members`, fourthToken.access_token)).status,
    401,
    'deleting an application revokes its active tokens'
  )
  assert.equal(
    (await start()).response.status,
    400,
    'deleted applications cannot start authorization'
  )
  assert.deepEqual(await (await request(path + '?type=authorized', owner.access_token)).json(), [])
})

test('F011 organization audit history enforces isolation, ranges, retention and truthful event details', async () => {
  const owner = await createAccount('audit-owner')
  const reader = await createAccount('audit-reader')
  const stranger = await createAccount('audit-stranger')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-audit',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  await request(`/organizations/${org.slug}`, owner.access_token, 'PATCH', {
    name: prefix + '-audit-updated',
  })
  await sql`insert into openstead.audit_events(user_id,organization_id,action,created_at,method,route,status)
    values(${reader.user.id},${org.id},'test.audit_failure',now(),'PATCH','/platform/organizations/{slug}',403),
    (${owner.user.id},${org.id},'test.expired',now()-interval '31 days','','',200)`
  const query = new URLSearchParams({
    iso_timestamp_start: new Date(Date.now() - 86400000).toISOString(),
    iso_timestamp_end: new Date(Date.now() + 60000).toISOString(),
  })
  const path = `/organizations/${org.slug}/audit?${query}`
  assert.equal((await request(path)).status, 401)
  assert.equal((await request(path, reader.access_token)).status, 403)
  assert.equal((await request(path, stranger.access_token)).status, 404)
  const response = await request(path, owner.access_token)
  assert.equal(response.status, 200, await response.clone().text())
  const logs = await response.json()
  assert.equal(logs.retention_period, 30)
  assert.ok(
    logs.result.some((e: { action: { name: string } }) => e.action.name === 'organization.updated')
  )
  const event = logs.result.find(
    (e: { action: { name: string } }) => e.action.name === 'test.audit_failure'
  )
  assert.equal(event.actor.user_id, reader.user.id)
  assert.equal(event.actor.email, reader.email)
  assert.equal(event.action.status, 403)
  assert.equal(event.action.method, 'PATCH')
  assert.ok(event.timestamp > Date.now() * 1000 - 60000000)
  assert.ok(
    !logs.result.some((e: { action: { name: string } }) => e.action.name === 'test.expired')
  )
  const accountLogs = await (await request('/profile/audit?' + query, owner.access_token)).json()
  assert.ok(
    !accountLogs.result.some(
      (e: { action: { name: string } }) => e.action.name === 'test.audit_failure'
    ),
    'account audit excludes other members activity'
  )
  const reversed = new URLSearchParams({
    iso_timestamp_start: new Date().toISOString(),
    iso_timestamp_end: new Date(Date.now() - 1000).toISOString(),
  })
  assert.equal(
    (await request(`/organizations/${org.slug}/audit?${reversed}`, owner.access_token)).status,
    400
  )
  const wide = new URLSearchParams({
    iso_timestamp_start: new Date(Date.now() - 40 * 86400000).toISOString(),
    iso_timestamp_end: new Date().toISOString(),
  })
  assert.equal(
    (await request(`/organizations/${org.slug}/audit?${wide}`, owner.access_token)).status,
    400
  )
  const future = new URLSearchParams({
    iso_timestamp_start: new Date(Date.now() + 86400000).toISOString(),
    iso_timestamp_end: new Date(Date.now() + 2 * 86400000).toISOString(),
  })
  assert.deepEqual(
    (await (await request(`/organizations/${org.slug}/audit?${future}`, owner.access_token)).json())
      .result,
    []
  )
  const { purgeExpiredAuditEvents } = await import('../src/audit.ts')
  await purgeExpiredAuditEvents()
  assert.equal(
    (
      await sql`select id from openstead.audit_events where organization_id=${org.id} and action='test.expired'`
    ).length,
    0
  )
  assert.ok(
    (await sql`select id from openstead.audit_events where organization_id=${org.id}`).length > 0
  )
})

test('F012 audit drains encrypt credentials, isolate owners, retry delivery and remove queued work', async () => {
  const { createServer } = await import('node:http')
  const { gunzipSync } = await import('node:zlib')
  const { runAuditDrainDelivery } = await import('../src/audit-drains.ts')
  let rejectDelivery = true
  const received: {
    headers: import('node:http').IncomingHttpHeaders
    events: { request_id: string; organization_slug: string; action: { name: string } }[]
  }[] = []
  const receiver = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const raw = Buffer.concat(chunks)
    received.push({
      headers: req.headers,
      events: JSON.parse(
        (req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString()
      ),
    })
    res.writeHead(rejectDelivery ? 503 : 204).end()
  })
  await new Promise<void>((resolve) => receiver.listen(8094, '127.0.0.1', resolve))
  try {
    const owner = await createAccount('drain-owner'),
      reader = await createAccount('drain-reader'),
      stranger = await createAccount('drain-stranger')
    const org = await (
      await request('/organizations', owner.access_token, 'POST', {
        name: prefix + '-drains',
        tier: 'tier_free',
      })
    ).json()
    await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
    const path = `/organizations/${org.slug}/analytics/audit-log-drains`
    const payload = {
      name: 'Audit receiver',
      description: 'Disposable receiver',
      type: 'webhook',
      config: {
        url: 'http://127.0.0.1:8094/events',
        http: 'http1',
        gzip: true,
        headers: { Authorization: 'Bearer f012-test-secret' },
      },
    }
    assert.equal((await request(path)).status, 401)
    assert.equal((await request(path, reader.access_token)).status, 403)
    assert.equal((await request(path, stranger.access_token)).status, 404)
    for (const url of [
      'http://127.0.0.1:8083/health',
      'https://169.254.169.254/',
      'https://10.0.0.1/',
      'https://user:pass@example.com/',
      'http://example.com/',
      'https://[::1]/',
    ]) {
      assert.equal(
        (
          await request(path, owner.access_token, 'POST', {
            ...payload,
            config: { ...payload.config, url },
          })
        ).status,
        400,
        url
      )
    }
    assert.equal(
      (
        await request(path, owner.access_token, 'POST', {
          ...payload,
          config: { ...payload.config, headers: { Host: 'internal' } },
        })
      ).status,
      400
    )
    assert.equal(
      (await request(path, owner.access_token, 'POST', { ...payload, type: 's3' })).status,
      400
    )
    const response = await request(path, owner.access_token, 'POST', payload)
    assert.equal(response.status, 201, await response.clone().text())
    const drain = await response.json()
    assert.equal(drain.config.headers.Authorization, '********')
    const [stored] =
      await sql`select config_encrypted from openstead.audit_drains where id=${drain.id}`
    assert.ok(!stored.config_encrypted.includes('f012-test-secret'))
    assert.equal((await request(path, owner.access_token, 'POST', payload)).status, 400)
    assert.equal(
      (await request(path + '/' + drain.token + '/test', owner.access_token, 'POST')).status,
      502
    )
    await runAuditDrainDelivery()
    const failed =
      await sql`select * from openstead.audit_drain_deliveries where drain_id=${drain.id}`
    assert.ok(
      failed.length > 0 &&
        failed.some((row) => row.attempts > 0 && row.delivered_at === null && row.last_error)
    )
    rejectDelivery = false
    const updated = await request(path + '/' + drain.token, owner.access_token, 'PUT', {
      ...payload,
      name: 'Updated destination',
      config: { ...payload.config, headers: drain.config.headers },
    })
    assert.equal(updated.status, 200, await updated.clone().text())
    assert.equal(
      (await request(path + '/' + drain.token + '/test', reader.access_token, 'POST')).status,
      403
    )
    const connectionTest = await request(
      path + '/' + drain.token + '/test',
      owner.access_token,
      'POST'
    )
    assert.equal(connectionTest.status, 200)
    assert.deepEqual(await connectionTest.json(), { 'connected?': true })
    await sql`update openstead.audit_drain_deliveries set next_attempt_at=now() where drain_id=${drain.id}`
    await runAuditDrainDelivery()
    const delivered =
      await sql`select * from openstead.audit_drain_deliveries where drain_id=${drain.id}`
    assert.ok(delivered.length > 0 && delivered.every((row) => row.delivered_at !== null))
    assert.ok(received.every((batch) => batch.headers.authorization === 'Bearer f012-test-secret'))
    assert.ok(
      received.every((batch) => batch.events.every((e) => e.organization_slug === org.slug))
    )
    assert.ok(
      received.some((batch) => batch.events.some((e) => e.action.name === 'audit_drain.created'))
    )
    const count = received.length
    await runAuditDrainDelivery()
    assert.equal(received.length, count, 'successful deliveries are not resent')
    assert.equal(
      (await request(path + '/' + drain.token, reader.access_token, 'DELETE')).status,
      403
    )
    assert.equal(
      (await request(path + '/' + drain.token, owner.access_token, 'DELETE')).status,
      200
    )
    assert.equal(
      (await sql`select * from openstead.audit_drain_deliveries where drain_id=${drain.id}`).length,
      0
    )
    assert.equal(
      (await request(path + '/' + drain.token + '/test', owner.access_token, 'POST')).status,
      404
    )
    assert.deepEqual(await (await request(path, owner.access_token)).json(), [])
    await runAuditDrainDelivery()
    assert.equal(received.length, count)
  } finally {
    await new Promise<void>((resolve, reject) =>
      receiver.close((error) => (error ? reject(error) : resolve()))
    )
  }
  const { createServer: createH2Server } = await import('node:http2')
  const { deliverAuditBatch } = await import('../src/audit-drain-delivery.ts')
  const h2 = createH2Server()
  let h2Body = ''
  h2.on('request', (req, res) => {
    req.on('data', (chunk) => {
      h2Body += chunk.toString()
    })
    req.on('end', () => {
      res.writeHead(204)
      res.end()
    })
  })
  await new Promise<void>((resolve) => h2.listen(8094, '127.0.0.1', resolve))
  try {
    await deliverAuditBatch(
      { url: 'http://127.0.0.1:8094/events', http: 'http2', gzip: false, headers: {} },
      [{ name: 'http2-test' }],
      'http2-check'
    )
    assert.deepEqual(JSON.parse(h2Body), [{ name: 'http2-test' }])
  } finally {
    await new Promise<void>((resolve) => h2.close(() => resolve()))
  }
})

test('F013 signed webhooks enforce scope, rotation, filters, replay and real lifecycle events', async () => {
  const { createServer } = await import('node:http'),
    { createHmac } = await import('node:crypto')
  const { runPlatformWebhooks, publishProjectWebhook } = await import('../src/webhook-events.ts')
  const captured: {
    id: string
    signature: string
    timestamp: string
    body: string
    auth: string
  }[] = []
  let status = 503
  const receiver = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk.toString()
    captured.push({
      id: String(req.headers['webhook-id']),
      signature: String(req.headers['webhook-signature']),
      timestamp: String(req.headers['webhook-timestamp']),
      auth: String(req.headers.authorization),
      body,
    })
    res.writeHead(status, { 'Content-Type': 'text/plain' }).end(status === 204 ? '' : 'retry later')
  })
  await new Promise<void>((resolve) => receiver.listen(8094, '127.0.0.1', resolve))
  try {
    const owner = await createAccount('webhook-owner'),
      reader = await createAccount('webhook-reader'),
      stranger = await createAccount('webhook-stranger')
    const org = await (
      await request('/organizations', owner.access_token, 'POST', {
        name: prefix + '-webhooks',
        tier: 'tier_free',
      })
    ).json()
    await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
    await useProFixture(org.id)
    const prefixPath = `/v2/organizations/${org.slug}/webhooks`,
      base = prefixPath + '/endpoints'
    const call = (path: string, token?: string, method = 'GET', body?: object) =>
      fetch('http://localhost:8083' + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      })
    const secret = 'whsec_' + randomBytes(32).toString('base64'),
      payload = {
        data: {
          type: 'endpoint',
          attributes: {
            url: 'http://127.0.0.1:8094/hooks',
            description: 'Disposable webhook',
            enabled: true,
            event_types: [{ type: '*' }],
            signing_secret: secret,
            custom_headers: { Authorization: 'Bearer f013-test' },
          },
        },
      }
    assert.equal((await call(base)).status, 401)
    assert.equal((await call(base, reader.access_token)).status, 403)
    assert.equal((await call(base, stranger.access_token)).status, 404)
    assert.equal(
      (
        await call(base, owner.access_token, 'POST', {
          data: {
            ...payload.data,
            attributes: { ...payload.data.attributes, url: 'http://169.254.169.254/' },
          },
        })
      ).status,
      400
    )
    assert.equal(
      (
        await call(base, owner.access_token, 'POST', {
          data: {
            ...payload.data,
            attributes: {
              ...payload.data.attributes,
              custom_headers: { 'Webhook-Signature': 'override' },
            },
          },
        })
      ).status,
      400
    )
    const created = await call(base, owner.access_token, 'POST', payload)
    assert.equal(created.status, 201, await created.clone().text())
    const endpoint = (await created.json()).data,
      id = endpoint.id
    assert.equal(endpoint.attributes.custom_headers.Authorization, '********')
    assert.equal(endpoint.attributes.signing_secret, undefined)
    const [stored] =
      await sql`select secrets_encrypted from openstead.webhook_endpoints where id=${id}`
    assert.ok(!stored.secrets_encrypted.includes(secret))
    assert.equal(
      (await call(base + '/' + id + '/test', owner.access_token, 'POST', {})).status,
      202
    )
    await runPlatformWebhooks()
    let list = (await (await call(base + '/' + id + '/deliveries', owner.access_token)).json()).data
    assert.equal(list.length, 1)
    assert.equal(list[0].attributes.status, 'failure')
    assert.equal(list[0].attributes.response_code, 503)
    const first = captured[0]
    assert.equal(
      first.signature,
      'v1,' +
        createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
          .update(`${first.id}.${first.timestamp}.${first.body}`)
          .digest('base64')
    )
    assert.equal(first.auth, 'Bearer f013-test')
    assert.equal(
      (await call(prefixPath + '/deliveries/' + list[0].id, stranger.access_token)).status,
      404
    )
    const details = await (
      await call(prefixPath + '/deliveries/' + list[0].id, owner.access_token)
    ).json()
    assert.equal(details.data.attributes.response_body, 'retry later')
    status = 204
    await sql`update openstead.webhook_deliveries set next_attempt_at=now() where endpoint_id=${id}`
    await runPlatformWebhooks()
    const [recovered] =
      await sql`select status,attempts from openstead.webhook_deliveries where endpoint_id=${id}`
    assert.equal(recovered.status, 'success')
    assert.ok(recovered.attempts >= 2, 'automatic retry acknowledges the recovered receiver')
    assert.equal(
      (await call(prefixPath + '/deliveries/' + list[0].id + '/retry', owner.access_token, 'POST'))
        .status,
      202
    )
    await runPlatformWebhooks()
    list = (await (await call(base + '/' + id + '/deliveries', owner.access_token)).json()).data
    assert.equal(list[0].attributes.status, 'success')
    assert.equal(captured.at(-1)?.id, first.id)
    const rotated = 'whsec_' + randomBytes(32).toString('base64')
    assert.equal(
      (
        await call(base + '/' + id, owner.access_token, 'PATCH', {
          data: { type: 'endpoint', attributes: { signing_secret: rotated } },
        })
      ).status,
      200
    )
    await call(base + '/' + id + '/test', owner.access_token, 'POST', {})
    await runPlatformWebhooks()
    const latest = captured.at(-1)!
    assert.equal(
      latest.signature,
      'v1,' +
        createHmac('sha256', Buffer.from(rotated.slice(6), 'base64'))
          .update(`${latest.id}.${latest.timestamp}.${latest.body}`)
          .digest('base64')
    )
    assert.equal(
      (
        await call(base + '/' + id, owner.access_token, 'PATCH', {
          data: { type: 'endpoint', attributes: { enabled: false } },
        })
      ).status,
      200
    )
    assert.equal(
      (await call(base + '/' + id + '/test', owner.access_token, 'POST', {})).status,
      409
    )
    await call(base + '/' + id, owner.access_token, 'PATCH', {
      data: {
        type: 'endpoint',
        attributes: { enabled: true, custom_headers: { Authorization: '********' } },
      },
    })
    const invite = await request(
      `/organizations/${org.slug}/members/invitations`,
      owner.access_token,
      'POST',
      { emails: [prefix + '-webhook-invite@example.test'], role_id: 3 }
    )
    assert.equal(invite.status, 201, await invite.clone().text())
    await runPlatformWebhooks()
    assert.ok(
      captured.some(
        (c) =>
          JSON.parse(c.body).type === 'v1.organization.member.invitation.created' &&
          !JSON.parse(c.body).payload.is_test
      )
    )
    const filter = new URLSearchParams({
      'filter[status]': 'eq(success)',
      'filter[response_code]': 'and(gte(200),lt(300))',
      'page[size]': '1',
    })
    const filtered = (
      await (await call(base + '/' + id + '/deliveries?' + filter, owner.access_token)).json()
    ).data
    assert.equal(filtered.length, 1)
    assert.equal(filtered[0].attributes.status, 'success')
    const next = (
      await (
        await call(
          base + '/' + id + '/deliveries?page[after]=' + filtered[0].id,
          owner.access_token
        )
      ).json()
    ).data
    assert.ok(next.every((row: { id: string }) => row.id !== filtered[0].id))
    const ref = 'f013-' + randomBytes(6).toString('hex')
    await sql`insert into openstead.projects(ref,organization_id,name) values(${ref},${org.id},'Disposable registered project')`
    const projectBase = `/v2/projects/${ref}/webhooks/endpoints`
    const projectCreated = await call(projectBase, owner.access_token, 'POST', {
      data: {
        ...payload.data,
        attributes: { ...payload.data.attributes, event_types: [{ type: 'v1.project.created' }] },
      },
    })
    assert.equal(projectCreated.status, 201, await projectCreated.clone().text())
    const projectId = (await projectCreated.json()).data.id
    assert.equal((await call(projectBase + '/' + projectId, stranger.access_token)).status, 404)
    assert.equal((await call(base + '/' + projectId, owner.access_token)).status, 404)
    await publishProjectWebhook(
      ref,
      'v1.project.created',
      { project_ref: ref },
      'f013-project:' + ref
    )
    await runPlatformWebhooks()
    assert.ok(
      captured.some(
        (c) =>
          JSON.parse(c.body).type === 'v1.project.created' &&
          JSON.parse(c.body).payload.project_ref === ref
      )
    )
    assert.equal((await call(base + '/' + id, owner.access_token, 'DELETE')).status, 200)
    assert.equal((await call(base + '/' + id, owner.access_token)).status, 404)
    assert.equal(
      (await sql`select id from openstead.webhook_deliveries where endpoint_id=${id}`).length,
      0
    )
    const before = captured.length
    await runPlatformWebhooks()
    assert.equal(captured.length, before)
  } finally {
    await new Promise<void>((resolve) => receiver.close(() => resolve()))
  }
})

test('F014 project creation provisions an isolated database and API, enforces limits, and reports initialization failures', async (t) => {
  const { runtimeSettings, openRuntimeSecrets, removeProjectRuntime } =
    await import('../src/project-runtime.ts')
  if (runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker') {
    t.skip('Development Docker runtime is not configured')
    return
  }
  const postgres = (await import('postgres')).default
  const owner = await createAccount('project-owner'),
    outsider = await createAccount('project-outsider'),
    readonly = await createAccount('project-reader')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-projects',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${readonly.user.id},'readonly')`
  const payload = {
    organization_slug: org.slug,
    name: 'Creation acceptance',
    cloud_provider: 'AWS',
    region_selection: { type: 'auto', code: 'auto' },
    db_pass: 'Project-Test-Strong-42!',
    postgres_engine: '17',
    release_channel: 'ga',
    high_availability: false,
    db_sql:
      "create table public.f014_probe(id integer primary key, value text); insert into public.f014_probe values(1,'initialized'); create table public.f014_private(id integer); alter table public.f014_private enable row level security; insert into public.f014_private values(1);",
  }
  assert.equal((await request('/projects', readonly.access_token, 'POST', payload)).status, 403)
  assert.equal((await request('/projects', outsider.access_token, 'POST', payload)).status, 404)
  assert.equal(
    (
      await request('/projects', owner.access_token, 'POST', {
        ...payload,
        high_availability: true,
        desired_instance_size: 'large',
      })
    ).status,
    400
  )
  assert.equal(
    (
      await request('/projects', owner.access_token, 'POST', {
        ...payload,
        region_selection: { type: 'specific', code: 'us-east-1' },
      })
    ).status,
    400
  )
  const created = await request('/projects', owner.access_token, 'POST', payload)
  assert.equal(created.status, 201, await created.clone().text())
  const project = await created.json()
  const refs = [project.ref]
  try {
    assert.equal(project.status, 'COMING_UP')
    assert.equal(project.region, 'local')
    assert.ok(!JSON.stringify(project).includes(payload.db_pass))
    assert.equal((await request('/projects/' + project.ref, outsider.access_token)).status, 404)
    let ready:
      | {
          status: string
          initialization_error: string | null
          runtime_secrets: string
          db_port: number
          rest_port: number
        }
      | undefined
    for (let i = 0; i < 120; i++) {
      const [row] = await sql`select * from openstead.projects where ref=${project.ref}`
      if (row.status !== 'COMING_UP') {
        ready = row as typeof ready
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    assert.equal(
      ready?.status,
      'ACTIVE_HEALTHY',
      ready?.initialization_error ?? 'Provisioning did not finish'
    )
    const secret = openRuntimeSecrets(ready!.runtime_secrets)
    const db = postgres({
      host: '127.0.0.1',
      port: ready!.db_port,
      username: 'postgres',
      password: payload.db_pass,
      database: 'postgres',
      max: 1,
    })
    try {
      assert.equal((await db`select value from public.f014_probe`)[0].value, 'initialized')
      assert.equal(
        (await db`select rolsuper from pg_roles where rolname=current_user`)[0].rolsuper,
        false
      )
      await assert.rejects(
        () => db`select * from openstead.organizations`,
        'project database cannot read control-plane accounts'
      )
    } finally {
      await db.end()
    }
    const data = await fetch(`http://127.0.0.1:${ready!.rest_port}/f014_probe`)
    assert.equal(data.status, 200, await data.clone().text())
    assert.equal((await data.json())[0].value, 'initialized')
    assert.deepEqual(
      await (await fetch(`http://127.0.0.1:${ready!.rest_port}/f014_private`)).json(),
      [],
      'RLS blocks anonymous reads'
    )
    const { runtimeApiKey } = await import('../src/project-gateway.ts')
    const key = await runtimeApiKey(project.ref, 'anon', secret.jwtSecret)
    const gateway = 'http://localhost:8083/project/' + project.ref + '/rest/v1/f014_probe'
    assert.equal((await fetch(gateway)).status, 401)
    assert.equal((await fetch(gateway, { headers: { apikey: key } })).status, 200)
    const wrongKey = await runtimeApiKey('00000000000000000000', 'anon', secret.jwtSecret)
    assert.equal((await fetch(gateway, { headers: { apikey: wrongKey } })).status, 401)
    const preflight = await fetch(gateway, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://customer.example',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'apikey',
      },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*')
    assert.equal(preflight.headers.get('access-control-allow-credentials'), null)
    const health = await fetch('http://localhost:8083/v1/projects/' + project.ref + '/health', {
      headers: { Authorization: 'Bearer ' + owner.access_token },
    })
    assert.equal(health.status, 200)
    assert.equal(
      (await health.json()).find((s: { name: string }) => s.name === 'db').status,
      'ACTIVE_HEALTHY'
    )
    assert.equal(
      (await request('/projects/' + project.ref + '/settings', outsider.access_token)).status,
      404
    )
    assert.ok(secret.jwtSecret.length >= 32)
    const list = await (
      await request(`/organizations/${org.slug}/projects`, owner.access_token)
    ).json()
    assert.ok(list.projects.some((p: { ref: string }) => p.ref === project.ref))
    const failed = await request('/projects', owner.access_token, 'POST', {
      ...payload,
      name: 'Invalid initialization',
      db_sql: 'select * from missing_initialization_table;',
    })
    assert.equal(failed.status, 201, await failed.clone().text())
    const failedRef = (await failed.json()).ref
    refs.push(failedRef)
    assert.equal(
      (
        await request('/projects', owner.access_token, 'POST', {
          ...payload,
          name: 'Over capacity',
        })
      ).status,
      409
    )

    for (let i = 0; i < 120; i++) {
      const [row] = await sql`select status from openstead.projects where ref=${failedRef}`
      if (row.status !== 'COMING_UP') break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    const [failedRow] = await sql`select * from openstead.projects where ref=${failedRef}`
    assert.equal(failedRow.status, 'INIT_FAILED')
    assert.equal(failedRow.runtime_secrets, null)
    assert.equal(
      (await request('/projects/' + failedRef + '/status', owner.access_token)).status,
      200
    )
  } finally {
    for (const ref of refs) {
      await removeProjectRuntime(ref)
      await sql`delete from openstead.projects where ref=${ref}`
    }
  }
})

test('F015 lifecycle preserves data, isolates ownership, serializes operations and deletes runtime resources', async (t) => {
  const { runtimeSettings, docker, removeProjectRuntime } =
    await import('../src/project-runtime.ts')
  if (runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker') {
    t.skip('Development runtime is not configured')
    return
  }
  const owner = await createAccount('f015-lifecycle-owner'),
    stranger = await createAccount('f015-lifecycle-outsider'),
    reader = await createAccount('f015-lifecycle-reader'),
    admin = await createAccount('f015-lifecycle-admin')
  const makeOrg = async (name: string) =>
    await (
      await request('/organizations', owner.access_token, 'POST', {
        name: prefix + '-' + name,
        tier: 'tier_free',
      })
    ).json()
  const source = await makeOrg('source'),
    target = await makeOrg('target')
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${source.id},${reader.user.id},'readonly'),(${source.id},${admin.user.id},'administrator')`
  const created = await request('/projects', owner.access_token, 'POST', {
    organization_slug: source.slug,
    name: 'Lifecycle acceptance',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'Lifecycle-Database-42!',
    db_sql:
      "create table public.lifecycle_probe(id integer primary key,value text); insert into public.lifecycle_probe values(1,'retained');",
  })
  assert.equal(created.status, 201, await created.clone().text())
  const { ref } = await created.json()
  const awaitStatus = async (status: string) => {
    for (let i = 0; i < 120; i++) {
      const response = await request('/projects/' + ref, owner.access_token)
      if (status === 'REMOVED' && response.status === 404) return
      const p = await response.json()
      if (p.status === status) return
      if (['PAUSE_FAILED', 'RESTORE_FAILED', 'INIT_FAILED'].includes(p.status))
        throw Error('Lifecycle failed: ' + JSON.stringify(p))
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    throw Error('Lifecycle deadline: ' + status)
  }
  const contents = async () => {
    const keys = await (
      await fetch('http://localhost:8083/v1/projects/' + ref + '/api-keys', {
        headers: { Authorization: 'Bearer ' + owner.access_token },
      })
    ).json()
    const res = await fetch('http://localhost:8083/project/' + ref + '/rest/v1/lifecycle_probe', {
      headers: { apikey: keys[0].api_key },
    })
    assert.equal(res.status, 200)
    assert.equal((await res.json())[0].value, 'retained')
  }
  try {
    await awaitStatus('ACTIVE_HEALTHY')
    await contents()
    assert.equal(
      (await request('/projects/' + ref + '/restart', reader.access_token, 'POST', {})).status,
      403
    )
    assert.equal(
      (await request('/projects/' + ref + '/pause', stranger.access_token, 'POST')).status,
      404
    )
    assert.equal((await request('/projects/' + ref, reader.access_token, 'DELETE')).status, 403)
    assert.equal(
      (await request('/organizations/' + source.slug, owner.access_token, 'DELETE')).status,
      409
    )
    assert.equal(
      (
        await request('/projects/' + ref, owner.access_token, 'PATCH', {
          name: 'Lifecycle renamed',
        })
      ).status,
      200
    )
    assert.equal(
      (await (await request('/projects/' + ref, owner.access_token)).json()).name,
      'Lifecycle renamed'
    )
    assert.equal(
      (await request('/projects/' + ref + '/restart', owner.access_token, 'POST', {})).status,
      202
    )
    await awaitStatus('ACTIVE_HEALTHY')
    await contents()
    assert.equal(
      (await request('/projects/' + ref + '/pause', owner.access_token, 'POST')).status,
      202
    )
    assert.equal(
      (await request('/projects/' + ref + '/pause', owner.access_token, 'POST')).status,
      202
    )
    assert.equal(
      (await request('/projects/' + ref + '/restart', owner.access_token, 'POST', {})).status,
      409
    )
    await awaitStatus('INACTIVE')
    const pauseStatus = await (
      await request('/projects/' + ref + '/pause/status', owner.access_token)
    ).json()
    assert.equal(pauseStatus.can_restore, true)
    assert.ok(pauseStatus.last_paused_on)
    assert.equal(
      await docker([
        'inspect',
        '--format',
        '{{.State.Running}}',
        'openstead-project-' + ref + '-db',
      ]),
      'false'
    )
    assert.equal(
      (await request('/projects/' + ref + '/restore', owner.access_token, 'POST', {})).status,
      202
    )
    await awaitStatus('ACTIVE_HEALTHY')
    await contents()
    const badPreview = await request(
      '/projects/' + ref + '/transfer/preview',
      owner.access_token,
      'POST',
      { target_organization_slug: 'unowned-org' }
    )
    assert.equal((await badPreview.json()).valid, false)
    const body = { target_organization_slug: target.slug }
    assert.equal(
      (await request('/projects/' + ref + '/transfer', admin.access_token, 'POST', body)).status,
      403
    )
    assert.equal(
      (
        await (
          await request('/projects/' + ref + '/transfer/preview', owner.access_token, 'POST', body)
        ).json()
      ).valid,
      true
    )
    assert.equal(
      (await request('/projects/' + ref + '/transfer', owner.access_token, 'POST', body)).status,
      200
    )
    assert.equal((await request('/projects/' + ref, reader.access_token)).status, 404)
    assert.equal((await request('/projects/' + ref, admin.access_token)).status, 404)
    assert.equal(
      (await (await request('/projects/' + ref, owner.access_token)).json()).organization_slug,
      target.slug
    )
    await contents()
    const events = await sql`select type from openstead.webhook_events where project_ref=${ref}`
    for (const type of [
      'v1.project.restarted',
      'v1.project.paused',
      'v1.project.restored',
      'v1.project.transferred',
    ])
      assert.ok(events.some((e) => e.type === type))
    const removed = await request('/projects/' + ref, owner.access_token, 'DELETE')
    assert.equal(removed.status, 200, await removed.clone().text())
    await awaitStatus('REMOVED')
    const list = await (
      await request('/organizations/' + target.slug + '/projects', owner.access_token)
    ).json()
    assert.ok(!list.projects.some((p: { ref: string }) => p.ref === ref))
    assert.ok(
      !(await docker(['volume', 'ls', '--format', '{{.Name}}']))
        .split('\n')
        .includes('openstead-project-' + ref + '-data')
    )
    assert.ok(
      !(await docker(['network', 'ls', '--format', '{{.Name}}']))
        .split('\n')
        .includes('openstead-project-' + ref)
    )
    const [row] =
      await sql`select runtime_secrets,db_port,rest_port from openstead.projects where ref=${ref}`
    assert.equal(row.runtime_secrets, null)
    assert.equal(row.db_port, null)
    assert.equal(row.rest_port, null)
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F016 overview exposes real scoped metadata, connection details, metrics and guarded credentials', async (t) => {
  const { runtimeSettings, removeProjectRuntime } = await import('../src/project-runtime.ts')
  if (runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker') {
    t.skip('Development runtime is not configured')
    return
  }
  const owner = await createAccount('f016-owner'),
    reader = await createAccount('f016-reader'),
    outsider = await createAccount('f016-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-overview',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  const password = 'F016-Database-Strong-42!'
  const created = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'Overview acceptance',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: password,
    db_sql:
      "create schema supabase_migrations; create table supabase_migrations.schema_migrations(version text primary key,name text); insert into supabase_migrations.schema_migrations values('20261221','overview_check'); create table public.f016_probe(id integer primary key); insert into public.f016_probe values(1);",
  })
  assert.equal(created.status, 201, await created.clone().text())
  const { ref } = await created.json()
  async function get(path: string, token = owner.access_token) {
    return fetch('http://localhost:8083' + path, { headers: { Authorization: 'Bearer ' + token } })
  }
  try {
    for (let i = 0; i < 120; i++) {
      const p = await (await request('/projects/' + ref, owner.access_token)).json()
      if (p.status === 'ACTIVE_HEALTHY') break
      if (p.status === 'INIT_FAILED') throw Error('Initialization failed')
      await new Promise((r) => setTimeout(r, 250))
    }
    const settings = await (
      await request('/projects/' + ref + '/settings', owner.access_token)
    ).json()
    assert.equal(settings.app_config.protocol, 'http')
    assert.ok(!JSON.stringify(settings).includes(password))
    const databases = await (
      await request('/projects/' + ref + '/databases', owner.access_token)
    ).json()
    const dbInfo = databases[0]
    const postgres = (await import('postgres')).default
    const db = postgres({
      host: dbInfo.db_host,
      port: dbInfo.db_port,
      database: dbInfo.db_name,
      username: dbInfo.db_user,
      password,
      max: 1,
    })
    try {
      assert.equal((await db`select count(*)::int as count from public.f016_probe`)[0].count, 1)
    } finally {
      await db.end()
    }
    const keys = await (await get('/v1/projects/' + ref + '/api-keys')).json()
    assert.ok(keys.find((k: { name: string }) => k.name === 'anon').api_key)
    assert.equal(keys.find((k: { name: string }) => k.name === 'service_role').api_key, '')
    assert.equal(
      (await get('/v1/projects/' + ref + '/api-keys/service_role?reveal=true', reader.access_token))
        .status,
      403
    )
    assert.equal(
      (
        await get(
          '/v1/projects/' + ref + '/api-keys/service_role?reveal=true',
          outsider.access_token
        )
      ).status,
      404
    )
    assert.ok(
      (await (await get('/v1/projects/' + ref + '/api-keys/service_role?reveal=true')).json())
        .api_key
    )
    const key = keys.find((k: { name: string }) => k.name === 'anon').api_key
    const response = await fetch('http://localhost:8083/project/' + ref + '/rest/v1/f016_probe', {
      headers: { apikey: key },
    })
    assert.equal(response.status, 200)
    const metrics = await (
      await request(
        '/projects/' + ref + '/analytics/endpoints/usage.api-counts?interval=1hr',
        owner.access_token
      )
    ).json()
    assert.equal(
      metrics.result.reduce(
        (sum: number, r: { total_rest_requests: number }) => sum + r.total_rest_requests,
        0
      ),
      1
    )
    assert.equal(
      (
        await request(
          '/projects/' + ref + '/analytics/endpoints/usage.api-counts?interval=1hr',
          outsider.access_token
        )
      ).status,
      404
    )
    const infra = await request('/projects/' + ref + '/infra-monitoring', owner.access_token)
    assert.equal(infra.status, 200, await infra.clone().text())
    const snapshot = await infra.json()
    assert.ok(Number.isFinite(snapshot.series.avg_cpu_usage.totalAverage))
    assert.ok(snapshot.series.disk_fs_size || snapshot.errors.disk_fs_size)
    assert.equal(
      (
        await request('/pg-meta/' + ref + '/query?key=migrations', outsider.access_token, 'POST', {
          query: 'ignored',
        })
      ).status,
      404
    )
    const migrations = await request(
      '/pg-meta/' + ref + '/query?key=migrations',
      owner.access_token,
      'POST',
      { query: 'drop table public.f016_probe;' }
    )
    assert.deepEqual(await migrations.json(), [{ version: '20261221', name: 'overview_check' }])
    const legacyDb = postgres({
      host: dbInfo.db_host,
      port: dbInfo.db_port,
      database: dbInfo.db_name,
      username: dbInfo.db_user,
      password,
      max: 1,
    })
    try {
      await legacyDb`alter table supabase_migrations.schema_migrations drop column name`
    } finally {
      await legacyDb.end()
    }
    const legacyMigrations = await request(
      '/pg-meta/' + ref + '/query?key=migrations',
      owner.access_token,
      'POST',
      { query: 'ignored' }
    )
    assert.deepEqual(await legacyMigrations.json(), [{ version: '20261221', name: null }])

    const retained = await fetch('http://localhost:8083/project/' + ref + '/rest/v1/f016_probe', {
      headers: { apikey: key },
    })
    assert.equal(retained.status, 200)
    assert.equal(
      (
        await request('/pg-meta/' + ref + '/query?key=unconfigured', owner.access_token, 'POST', {
          query: 'drop table public.f016_probe;',
        })
      ).status,
      503
    )
    assert.deepEqual(await (await get('/v1/projects/' + ref + '/branches')).json(), [])
    const backups = await (await get('/platform/database/' + ref + '/backups')).json()
    assert.equal(backups.walg_enabled, false)
    assert.deepEqual(backups.backups, [])
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F017 API configuration applies, enforces access, recovers drift and preserves project data', async (t) => {
  const { runtimeSettings, removeProjectRuntime, openRuntimeSecrets, docker } =
    await import('../src/project-runtime.ts')
  const { reconcileApiConfigs } = await import('../src/project-api-config.ts')
  const { runtimeApiKey } = await import('../src/project-gateway.ts')
  if (runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker') {
    t.skip('Development runtime is not configured')
    return
  }
  const owner = await createAccount('f017-owner'),
    reader = await createAccount('f017-reader'),
    outsider = await createAccount('f017-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-settings',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  const created = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F017 API settings',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F017-Database-Strong-42!',
    db_sql:
      'create table public.f017_probe(id int primary key); insert into public.f017_probe values(1),(2),(3);',
  })
  assert.equal(created.status, 201, await created.clone().text())
  const { ref } = await created.json()
  const path = '/projects/' + ref + '/config/postgrest'
  const config = {
    db_schema: 'public',
    db_extra_search_path: 'public',
    max_rows: 1000,
    db_pool: 10,
  }
  const query = (key: string, query: string, token = owner.access_token) =>
    request('/pg-meta/' + ref + '/query?key=' + key, token, 'POST', { query })
  try {
    let ready: any
    for (let i = 0; i < 120; i++) {
      const [p] = await sql`select * from openstead.projects where ref=${ref}`
      ready = p
      if (p.status === 'ACTIVE_HEALTHY') break
      if (p.status === 'INIT_FAILED') throw Error('Initialization failed')
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.equal(ready.status, 'ACTIVE_HEALTHY')
    assert.deepEqual(await (await request(path, reader.access_token)).json(), config)
    assert.equal((await request(path, outsider.access_token)).status, 404)
    assert.equal((await request(path, reader.access_token, 'PATCH', config)).status, 403)
    assert.equal((await request(path, outsider.access_token, 'PATCH', config)).status, 404)
    assert.equal(
      (await request(path, owner.access_token, 'PATCH', { ...config, db_pool: 11 })).status,
      400
    )
    assert.equal(
      (
        await request(path, owner.access_token, 'PATCH', {
          ...config,
          db_schema: 'openstead_internal',
        })
      ).status,
      400
    )
    assert.equal(
      (await request(path, owner.access_token, 'PATCH', { ...config, db_schema: 'missing_schema' }))
        .status,
      400
    )
    const key = await runtimeApiKey(
      ref,
      'anon',
      openRuntimeSecrets(ready.runtime_secrets).jwtSecret
    )
    const data = () =>
      fetch('http://localhost:8083/project/' + ref + '/rest/v1/f017_probe', {
        headers: { apikey: key },
      })
    assert.equal((await (await data()).json()).length, 3)
    const limited = await request(path, owner.access_token, 'PATCH', {
      ...config,
      max_rows: 1,
      db_pool: 2,
    })
    assert.equal(limited.status, 200, await limited.clone().text())
    assert.equal((await (await data()).json()).length, 1)
    assert.equal((await (await request(path, owner.access_token)).json()).db_pool, 2)
    assert.equal(
      (await query('schemas', 'select nspname as name from pg_namespace', reader.access_token))
        .status,
      200
    )
    assert.equal(
      (await query('schemas', 'delete from public.f017_probe', reader.access_token)).status,
      400
    )
    assert.equal(
      (await query('schemas', 'COMMIT; DROP TABLE public.f017_probe', reader.access_token)).status,
      400
    )
    assert.equal(
      (
        await query(
          'update-default-privileges',
          'revoke select on public.f017_probe from anon',
          reader.access_token
        )
      ).status,
      403
    )
    assert.equal(
      (await query('update-default-privileges', 'grant select on public.f017_probe to anon'))
        .status,
      200
    )
    assert.equal(
      (await request(path, owner.access_token, 'PATCH', { ...config, db_schema: '' })).status,
      200
    )
    assert.equal((await data()).status, 503)
    assert.equal((await request(path, owner.access_token, 'PATCH', config)).status, 200)
    assert.equal((await (await data()).json()).length, 3)
    const hardenedSchema = await query(
      'create-and-expose-api-schema',
      'create schema if not exists api; grant usage on schema api to anon,authenticated;'
    )
    assert.equal(hardenedSchema.status, 200)
    assert.equal(
      (
        await request(path, owner.access_token, 'PATCH', {
          ...config,
          db_schema: 'api',
          db_extra_search_path: '',
        })
      ).status,
      200
    )
    assert.equal((await data()).status, 404, 'public objects are not reachable after hardening')
    const pg = (await import('postgres')).default
    const admin = pg({
      host: '127.0.0.1',
      port: ready.db_port,
      username: 'openstead_admin',
      password: openRuntimeSecrets(ready.runtime_secrets).adminPassword,
      database: 'postgres',
      max: 1,
    })
    try {
      await admin`alter role authenticator set pgrst.db_schemas='public'`
      const override = await query(
        'authenticator-role-config',
        "select rolconfig from pg_roles where rolname='authenticator'"
      )
      assert.ok(JSON.stringify(await override.json()).includes('pgrst.db_schemas=public'))
      assert.equal(
        (await query('', 'alter role authenticator reset pgrst.db_schemas', reader.access_token))
          .status,
        403
      )
      assert.equal((await query('', 'alter role authenticator reset pgrst.db_schemas')).status, 200)
      assert.equal(
        (
          await query(
            '',
            'alter role authenticator reset pgrst.db_schemas; drop table public.f017_probe'
          )
        ).status,
        503
      )
    } finally {
      await admin.end()
    }
    const omittedPool = { ...config }
    delete (omittedPool as { db_pool?: number }).db_pool
    assert.equal((await request(path, owner.access_token, 'PATCH', omittedPool)).status, 200)
    assert.equal(
      (await (await request(path, owner.access_token)).json()).db_pool,
      10,
      'clearing pool size restores the runtime default'
    )
    await docker(['rm', '--force', 'openstead-project-' + ref + '-rest'])
    await reconcileApiConfigs()
    assert.equal(
      (await (await data()).json()).length,
      3,
      'reconciliation restores a missing API container without removing database data'
    )
    const containerId = await docker([
      'inspect',
      '--format',
      '{{.Id}}',
      'openstead-project-' + ref + '-rest',
    ])
    await reconcileApiConfigs()
    assert.equal(
      await docker(['inspect', '--format', '{{.Id}}', 'openstead-project-' + ref + '-rest']),
      containerId,
      'unchanged desired state must not restart the Data API'
    )
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await request(path, owner.access_token, 'PATCH', config)).status, 403)
    await sql`update openstead.organizations set mfa_enforced=false where id=${org.id}`
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F018 infrastructure topology and retained metrics reflect the scoped runtime and fail honestly', async (t) => {
  const { runtimeSettings, removeProjectRuntime, docker } =
    await import('../src/project-runtime.ts')
  const { sampleProjectMetrics } = await import('../src/project-metrics.ts')
  if (runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker') {
    t.skip('Development runtime is not configured')
    return
  }
  const owner = await createAccount('f018-owner'),
    outsider = await createAccount('f018-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-infrastructure',
      tier: 'tier_free',
    })
  ).json()
  const created = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F018 Infrastructure',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F018-Database-Strong-42!',
  })
  assert.equal(created.status, 201, await created.clone().text())
  const { ref } = await created.json()
  try {
    let p: any
    for (let i = 0; i < 120; i++) {
      ;[p] = await sql`select * from openstead.projects where ref=${ref}`
      if (p.status === 'ACTIVE_HEALTHY') break
      if (p.status === 'INIT_FAILED') throw Error('Initialization failed')
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.equal(p.status, 'ACTIVE_HEALTHY')
    const topology = await (
      await request('/projects/' + ref + '/databases', owner.access_token)
    ).json()
    assert.equal(topology.length, 1)
    assert.equal(topology[0].identifier, ref)
    assert.equal(topology[0].region, 'local')
    assert.equal(topology[0].cloud_provider, 'OPENSTEAD')
    assert.deepEqual(
      await (await request('/projects/' + ref + '/load-balancers', owner.access_token)).json(),
      []
    )
    const endpoint = '/projects/' + ref + '/infra-monitoring'
    assert.equal((await request(endpoint, outsider.access_token)).status, 404)
    const current = await request(endpoint, owner.access_token)
    assert.equal(current.status, 200, await current.clone().text())
    const metrics = await current.json()
    assert.ok(metrics.series.max_cpu_usage.total >= 0)
    assert.ok(metrics.series.ram_usage.total >= 0)
    assert.ok(metrics.series.pg_database_size.total > 0)
    assert.ok(metrics.series.pg_stat_database_num_backends.total >= 1)
    const { blockStorageEnabled } = await import('../src/project-block-storage.ts')
    if (blockStorageEnabled)
      assert.ok(
        metrics.series.disk_fs_size.total < 1024 ** 3,
        'only the project filesystem capacity is reported'
      )
    else assert.equal(metrics.series.disk_fs_size, undefined)
    const [sample] =
      await sql`select * from openstead.project_resource_metrics where project_ref=${ref} order by sampled_at desc limit 1`
    assert.equal(Number(sample.database_bytes), metrics.series.pg_database_size.total)
    await sampleProjectMetrics(p)
    const [count] =
      await sql`select count(*)::int as count from openstead.project_resource_metrics where project_ref=${ref}`
    assert.equal(count.count, 1, 'concurrent chart requests reuse a recent sample')
    await sql`insert into openstead.project_resource_metrics(project_ref,sampled_at,cpu_percent,ram_percent,database_bytes,connections) values(${ref},now()-interval '2 hours',12,34,1234,3)`
    const history = await request(
      endpoint +
        '?startDate=' +
        encodeURIComponent(new Date(Date.now() - 3 * 3600000).toISOString()) +
        '&endDate=' +
        encodeURIComponent(new Date(Date.now() + 1000).toISOString()) +
        '&interval=1h&attributes=max_cpu_usage&attributes=ram_usage&attributes=disk_fs_size',
      owner.access_token
    )
    assert.equal(history.status, 200)
    const historical = await history.json()
    assert.ok(historical.data.length >= 2)
    if (blockStorageEnabled) assert.ok(historical.series.disk_fs_size.total > 0)
    else
      assert.equal(
        historical.errors.disk_fs_size.message,
        'This runtime does not expose this metric.'
      )
    assert.equal(historical.series.pg_database_size, undefined)
    assert.equal(
      (await request(endpoint + '?databaseIdentifier=another-project', owner.access_token)).status,
      404
    )
    assert.equal((await request(endpoint + '?interval=invalid', owner.access_token)).status, 400)
    assert.equal(
      (await request(endpoint + '?startDate=2020-01-01&endDate=2021-01-01', owner.access_token))
        .status,
      400
    )
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await request(endpoint, owner.access_token)).status, 403)
    await sql`update openstead.organizations set mfa_enforced=false where id=${org.id}`
    await sql`update openstead.projects set status='INACTIVE' where ref=${ref}`
    assert.equal((await request(endpoint, owner.access_token)).status, 409)
    await sql`update openstead.projects set status='ACTIVE_HEALTHY' where ref=${ref}`
    await sql`delete from openstead.project_resource_metrics where project_ref=${ref}`
    await docker(['stop', 'openstead-project-' + ref + '-db'])
    assert.equal(
      (await request(endpoint, owner.access_token)).status,
      503,
      'unavailable runtime returns an error instead of zero metrics'
    )
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F019 compute resize applies quotas, preserves data and recovers failed jobs', async (t) => {
  const { runtimeSettings, removeProjectRuntime, docker, openRuntimeSecrets } =
    await import('../src/project-runtime.ts')
  const { runtimeApiKey } = await import('../src/project-gateway.ts')
  if (runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker') {
    t.skip('Development runtime is not configured')
    return
  }
  const owner = await createAccount('f019-owner'),
    reader = await createAccount('f019-reader'),
    outsider = await createAccount('f019-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-compute',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  const creation = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F019 Compute',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F019-Database-Strong-42!',
    db_sql: 'create table public.f019_probe(id int); insert into public.f019_probe values(19);',
  })
  assert.equal(creation.status, 201, await creation.clone().text())
  const { ref } = await creation.json()
  await useProFixture(org.id)
  const endpoint = '/projects/' + ref + '/billing/addons',
    body = (size: string) => ({ addon_type: 'compute_instance', addon_variant: 'ci_' + size })
  async function wait() {
    for (let i = 0; i < 160; i++) {
      const p = await (await request('/projects/' + ref, owner.access_token)).json()
      if (p.status === 'ACTIVE_HEALTHY') return p
      await new Promise((r) => setTimeout(r, 250))
    }
    throw Error('Project status deadline')
  }
  async function finished() {
    for (let i = 0; i < 160; i++) {
      const s = await (await request('/projects/' + ref + '/status', owner.access_token)).json()
      if (s.compute_operation?.status !== 'pending') return s
      await new Promise((r) => setTimeout(r, 250))
    }
    throw Error('Compute job deadline')
  }
  try {
    await wait()
    const catalog = await (await request(endpoint, owner.access_token)).json()
    assert.equal(catalog.available_addons[0].variants.length, 2)
    assert.equal(catalog.available_addons[0].variants[1].meta.memory_gb, 1)
    assert.equal(catalog.available_addons[0].variants[1].price, 9)
    assert.equal((await request(endpoint, owner.access_token, 'POST', body('micro'))).status, 409)
    assert.equal((await request(endpoint, reader.access_token, 'POST', body('micro'))).status, 403)
    assert.equal(
      (await request(endpoint, outsider.access_token, 'POST', body('micro'))).status,
      404
    )
    assert.equal((await request(endpoint, owner.access_token, 'POST', body('large'))).status, 400)
    const held = await sql.reserve()
    await held`select pg_advisory_lock(714015)`
    try {
      const accepted = await request(endpoint, owner.access_token, 'POST', body('micro'), 900)
      assert.equal(accepted.status, 202, await accepted.clone().text())
      const job = await accepted.json()
      assert.equal((await request(endpoint, owner.access_token, 'POST', body('nano'))).status, 409)
      const duplicate = await (
        await request(endpoint, owner.access_token, 'POST', body('micro'), 900)
      ).json()
      assert.equal(duplicate.operation_id, job.operation_id)
      assert.equal(
        (await request('/projects/' + ref + '/pause', owner.access_token, 'POST', {})).status,
        409
      )
    } finally {
      await held`select pg_advisory_unlock(714015)`
      held.release()
    }
    assert.equal((await finished()).compute_operation.status, 'succeeded')
    assert.equal((await wait()).infra_compute_size, 'micro')
    const quota = JSON.parse(
      await docker([
        'inspect',
        '--format',
        '{{json .HostConfig}}',
        'openstead-project-' + ref + '-db',
      ])
    )
    assert.equal(quota.Memory, 1024 ** 3)
    assert.equal(quota.NanoCpus, 1e9)
    const [p] = await sql`select * from openstead.projects where ref=${ref}`
    const key = await runtimeApiKey(ref, 'anon', openRuntimeSecrets(p.runtime_secrets).jwtSecret)
    const data = await fetch('http://localhost:8083/project/' + ref + '/rest/v1/f019_probe', {
      headers: { apikey: key },
    })
    assert.deepEqual(await data.json(), [{ id: 19 }])
    const held2 = await sql.reserve()
    await held2`select pg_advisory_lock(714015)`
    try {
      assert.equal((await request(endpoint, owner.access_token, 'POST', body('nano'))).status, 202)
      await sql`update openstead.project_compute_jobs set target_size='invalid-test-size' where project_ref=${ref} and status='pending'`
    } finally {
      await held2`select pg_advisory_unlock(714015)`
      held2.release()
    }
    const failed = await finished()
    assert.equal(failed.compute_operation.status, 'failed')
    assert.ok(failed.compute_operation.error.includes('previous size was restored'))
    assert.equal(failed.compute_size, 'micro')
    await wait()
    assert.equal((await request(endpoint, owner.access_token, 'POST', body('nano'))).status, 202)
    assert.equal((await finished()).compute_operation.status, 'succeeded')
    const small = JSON.parse(
      await docker([
        'inspect',
        '--format',
        '{{json .HostConfig}}',
        'openstead-project-' + ref + '-db',
      ])
    )
    assert.equal(small.Memory, 512 * 1024 ** 2)
    assert.equal(small.NanoCpus, 0.5e9)
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await request(endpoint, owner.access_token, 'POST', body('micro'))).status, 403)
    await sql`update openstead.organizations set mfa_enforced=false where id=${org.id}`
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F020 block disks grow the mounted filesystem, retain data and recover retryable failures', async (t) => {
  const { runtimeApiKey } = await import('../src/project-gateway.ts')
  const { blockStorageEnabled, readProjectDisk, localVolume } =
    await import('../src/project-block-storage.ts')
  if (!blockStorageEnabled) {
    t.skip('Local block storage is not configured')
    return
  }
  const { removeProjectRuntime, docker, openRuntimeSecrets } =
    await import('../src/project-runtime.ts')
  const owner = await createAccount('f020-owner'),
    reader = await createAccount('f020-reader'),
    outsider = await createAccount('f020-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-disk',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  const creation = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F020 Disk',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F020-Database-Strong-42!',
    db_sql:
      "create table public.f020_probe(id int, value text); insert into public.f020_probe values(20,'preserved');",
  })
  assert.equal(creation.status, 201, await creation.clone().text())
  const { ref } = await creation.json()
  const endpoint = '/projects/' + ref + '/disk'
  const body = (size: number) => ({
    attributes: { type: 'gp3', size_gb: size, iops: 0, throughput_mbps: 0 },
  })
  async function ready() {
    for (let i = 0; i < 200; i++) {
      const p = await (await request('/projects/' + ref, owner.access_token)).json()
      if (p.status === 'ACTIVE_HEALTHY') return p
      if (p.status === 'INIT_FAILED') throw Error(p.initialization_error)
      await new Promise((r) => setTimeout(r, 250))
    }
    throw Error('Disk project readiness deadline')
  }
  async function finished() {
    for (let i = 0; i < 160; i++) {
      const disk = await (await request(endpoint, owner.access_token)).json()
      if (disk.operation?.status !== 'pending') return disk
      await new Promise((r) => setTimeout(r, 250))
    }
    throw Error('Disk resize deadline')
  }
  try {
    await ready()
    const initial = await readProjectDisk(ref)
    assert.equal(initial.deviceBytes, 1024 ** 3)
    const [p] = await sql`select * from openstead.projects where ref=${ref}`
    const key = await runtimeApiKey(ref, 'anon', openRuntimeSecrets(p.runtime_secrets).jwtSecret)
    async function preserved() {
      const response = await fetch('http://localhost:8083/project/' + ref + '/rest/v1/f020_probe', {
        headers: { apikey: key },
      })
      assert.deepEqual(await response.json(), [{ id: 20, value: 'preserved' }])
    }
    await preserved()
    assert.equal((await request(endpoint, reader.access_token)).status, 200)
    assert.equal((await request(endpoint, reader.access_token, 'POST', body(2))).status, 403)
    assert.equal((await request(endpoint, outsider.access_token)).status, 404)
    assert.equal((await request(endpoint, owner.access_token, 'POST', body(5))).status, 400)
    assert.equal(
      (
        await request(endpoint, owner.access_token, 'POST', {
          attributes: { ...body(2).attributes, iops: 3000 },
        })
      ).status,
      400
    )
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await request(endpoint, owner.access_token, 'POST', body(2))).status, 403)
    await sql`update openstead.organizations set mfa_enforced=false where id=${org.id}`
    const held = await sql.reserve()
    await held`select pg_advisory_lock(714015)`
    try {
      const accepted = await request(endpoint, owner.access_token, 'POST', body(2))
      assert.equal(accepted.status, 202, await accepted.clone().text())
      const job = await accepted.json()
      assert.equal(
        (await (await request(endpoint, owner.access_token, 'POST', body(2))).json()).operation_id,
        job.operation_id
      )
      assert.equal((await request(endpoint, owner.access_token, 'POST', body(3))).status, 409)
      assert.equal(
        (await request('/projects/' + ref + '/pause', owner.access_token, 'POST', {})).status,
        409
      )
      assert.equal(
        (
          await request('/projects/' + ref + '/billing/addons', owner.access_token, 'POST', {
            addon_type: 'compute_instance',
            addon_variant: 'ci_micro',
          })
        ).status,
        409
      )
    } finally {
      await held`select pg_advisory_unlock(714015)`
      held.release()
    }
    const done = await finished()
    assert.equal(done.operation.status, 'succeeded', JSON.stringify(done))
    const grown = await readProjectDisk(ref)
    assert.equal(grown.deviceBytes, 2 * 1024 ** 3)
    assert.ok(grown.capacity > initial.capacity * 1.8)
    await preserved()
    assert.equal((await request(endpoint, owner.access_token, 'POST', body(1))).status, 400)
    assert.equal((await request(endpoint, owner.access_token, 'POST', body(2))).status, 200)
    assert.equal(
      (await request('/projects/' + ref + '/restart', owner.access_token, 'POST', {})).status,
      202
    )
    await ready()
    assert.equal((await readProjectDisk(ref)).deviceBytes, 2 * 1024 ** 3)
    await preserved()
    // An inaccessible owned backing file must fail visibly, never be reformatted or replaced.
    await docker([
      'exec',
      'openstead-project-' + ref + '-db',
      'mv',
      '/openstead-disk/owner',
      '/openstead-disk/owner.saved',
    ])
    assert.equal((await request(endpoint, owner.access_token, 'POST', body(3))).status, 202)
    const failure = await finished()
    assert.equal(failure.operation.status, 'failed')
    assert.equal(failure.attributes.size_gb, 2)
    assert.equal(
      await docker([
        'exec',
        'openstead-project-' + ref + '-db',
        'psql',
        '-U',
        'openstead_admin',
        '-d',
        'postgres',
        '-Atc',
        'select value from public.f020_probe where id=20',
      ]),
      'preserved'
    )
    await docker([
      'exec',
      'openstead-project-' + ref + '-db',
      'mv',
      '/openstead-disk/owner.saved',
      '/openstead-disk/owner',
    ])
    assert.equal(
      (await request('/projects/' + ref + '/restart', owner.access_token, 'POST', {})).status,
      202
    )
    await ready()
    const [lostMetadata] =
      await sql`select volume_id from openstead.project_disks where project_ref=${ref}`
    await localVolume('DeleteVolume', { VolumeId: lostMetadata.volume_id })
    assert.equal((await request(endpoint, owner.access_token, 'POST', body(3))).status, 202)
    assert.equal((await finished()).operation.status, 'succeeded')
    assert.equal((await readProjectDisk(ref)).deviceBytes, 3 * 1024 ** 3)
    await preserved()
    const usage = await (await request(endpoint + '/util', owner.access_token)).json()
    assert.ok(usage.metrics.fs_size_bytes > 2 * 1024 ** 3)
    assert.ok(usage.metrics.fs_used_bytes > 0)
    assert.ok(usage.metrics.fs_avail_bytes > 0)
    const audit =
      await sql`select action from openstead.audit_events where organization_id=${org.id} and action like 'project.disk_resize_%'`
    assert.ok(audit.some((e) => e.action === 'project.disk_resize_completed'))
    assert.ok(audit.some((e) => e.action === 'project.disk_resize_failed'))
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F021 physical read replicas stream writes, reject replica writes, enforce scope and retain the primary after deletion', async (t) => {
  const { blockStorageEnabled } = await import('../src/project-block-storage.ts')
  if (!blockStorageEnabled) {
    t.skip('Block runtime not configured')
    return
  }
  const { removeProjectRuntime, openRuntimeSecrets, docker } =
    await import('../src/project-runtime.ts')
  const { runtimeApiKey } = await import('../src/project-gateway.ts')
  const owner = await createAccount('f021-owner'),
    reader = await createAccount('f021-reader'),
    outsider = await createAccount('f021-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-replicas',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  const creation = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F021 Replicas',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F021-Database-Strong-42!',
    db_sql:
      "create table public.f021_probe(id int, value text); insert into public.f021_probe values(21,'original');",
  })
  assert.equal(creation.status, 201, await creation.clone().text())
  const { ref } = await creation.json()
  await useProFixture(org.id)
  async function v1(path: string, body: object, token = owner.access_token) {
    return fetch('http://localhost:8083/v1/projects/' + ref + '/read-replicas/' + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
        'X-Openstead-Monthly-Cents': '1500',
      },
      body: JSON.stringify(body),
    })
  }
  async function primaryReady() {
    for (let i = 0; i < 160; i++) {
      const p = await (await request('/projects/' + ref, owner.access_token)).json()
      if (p.status === 'ACTIVE_HEALTHY') return p
      await new Promise((r) => setTimeout(r, 250))
    }
    throw Error('Primary readiness deadline')
  }
  async function waitReplica(id: string, status = 'ACTIVE_HEALTHY') {
    for (let i = 0; i < 200; i++) {
      const list = await (
        await request('/projects/' + ref + '/databases', owner.access_token)
      ).json()
      const r = list.find((r: { identifier: string }) => r.identifier === id)
      if (status === 'REMOVED' && !r) return
      if (r?.status === status) return r
      if (r?.status === 'INIT_READ_REPLICA_FAILED') throw Error(r.error)
      await new Promise((r) => setTimeout(r, 250))
    }
    throw Error('Replica status deadline')
  }
  try {
    await primaryReady()
    assert.equal(
      (await v1('setup', { read_replica_region: 'local' }, reader.access_token)).status,
      403
    )
    assert.equal(
      (await v1('setup', { read_replica_region: 'local' }, outsider.access_token)).status,
      404
    )
    assert.equal((await v1('setup', { read_replica_region: 'us-east-1' })).status, 400)
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await v1('setup', { read_replica_region: 'local' })).status, 403)
    await sql`update openstead.organizations set mfa_enforced=false where id=${org.id}`
    const createdReplica = await v1('setup', { read_replica_region: 'local' })
    assert.equal(createdReplica.status, 202, await createdReplica.clone().text())
    const { identifier } = await createdReplica.json()
    const replica = await waitReplica(identifier)
    assert.equal(replica.region, 'local')
    const metadata = await fetch(
      'http://localhost:8083/platform/pg-meta/' + ref + '/query?key=schemas',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + owner.access_token,
          'Content-Type': 'application/json',
          'x-connection-encrypted': 'openstead-replica:' + identifier,
        },
        body: JSON.stringify({ query: 'select pg_is_in_recovery() as standby' }),
      }
    )
    assert.equal(metadata.status, 200, await metadata.clone().text())
    assert.deepEqual(await metadata.json(), [{ standby: true }])
    const crossProject = await fetch(
      'http://localhost:8083/platform/pg-meta/' + ref + '/query?key=schemas',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + owner.access_token,
          'Content-Type': 'application/json',
          'x-connection-encrypted': 'openstead-replica:00000000000000000000',
        },
        body: JSON.stringify({ query: 'select 1' }),
      }
    )
    assert.equal(crossProject.status, 404)

    const [p] = await sql`select * from openstead.projects where ref=${ref}`
    const apiKey = await runtimeApiKey(ref, 'anon', openRuntimeSecrets(p.runtime_secrets).jwtSecret)
    const gateway =
      'http://localhost:8083/project/' + ref + '/replicas/' + identifier + '/rest/v1/f021_probe'
    const headers = { apikey: apiKey, 'Content-Type': 'application/json' }
    const initial = await fetch(gateway, { headers })
    assert.equal(initial.status, 200, await initial.clone().text())
    assert.deepEqual(await initial.json(), [{ id: 21, value: 'original' }])
    const forbidden = await fetch(gateway, {
      headers,
      method: 'POST',
      body: JSON.stringify({ id: 22, value: 'forbidden' }),
    })
    assert.equal(forbidden.status, 405)
    assert.equal((await v1('setup', { read_replica_region: 'local' })).status, 409)
    await docker([
      'exec',
      'openstead-project-' + ref + '-db',
      'psql',
      '-U',
      'openstead_admin',
      '-d',
      'postgres',
      '-c',
      "insert into public.f021_probe values(22,'streamed')",
    ])
    let rows
    for (let i = 0; i < 80; i++) {
      rows = await (await fetch(gateway, { headers })).json()
      if (Array.isArray(rows) && rows.length === 2) break
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.deepEqual(rows, [
      { id: 21, value: 'original' },
      { id: 22, value: 'streamed' },
    ])
    const lag = await request(
      '/projects/' + ref + '/databases/' + identifier + '/lag',
      owner.access_token
    )
    assert.equal(lag.status, 200, await lag.clone().text())
    assert.ok((await lag.json()).bytes >= 0)
    assert.equal(
      (
        await request(
          '/projects/' + ref + '/databases/' + identifier + '/lag',
          outsider.access_token
        )
      ).status,
      404
    )
    const restart = await request('/projects/' + ref + '/restart', owner.access_token, 'POST', {
      database_identifier: identifier,
    })
    assert.equal(restart.status, 202)
    await waitReplica(identifier)
    assert.equal((await fetch(gateway, { headers })).status, 200)
    const wrongKey = await runtimeApiKey(
      '00000000000000000000',
      'anon',
      openRuntimeSecrets(p.runtime_secrets).jwtSecret
    )
    assert.equal((await fetch(gateway, { headers: { apikey: wrongKey } })).status, 401)
    assert.equal((await fetch(gateway, { method: 'OPTIONS' })).status, 204)
    const directPort = (
      await sql`select rest_port from openstead.project_replicas where identifier=${identifier}`
    )[0].rest_port
    const directWrite = await fetch('http://localhost:' + directPort + '/f021_probe', {
      headers,
      method: 'POST',
      body: JSON.stringify({ id: 99, value: 'rejected' }),
    })
    assert.ok(
      directWrite.status >= 400,
      'physical standby rejects writes even without the routing gateway'
    )
    const primaryWrite = await fetch(
      'http://localhost:8083/project/' + ref + '/rest/v1/f021_probe',
      { headers, method: 'POST', body: JSON.stringify({ id: 23, value: 'primary-api' }) }
    )
    assert.equal(primaryWrite.status, 201, await primaryWrite.clone().text())
    const sized = await request(
      '/projects/' + ref + '/billing/addons',
      owner.access_token,
      'POST',
      { addon_type: 'compute_instance', addon_variant: 'ci_micro' }
    )
    assert.equal(sized.status, 202, await sized.clone().text())
    await primaryReady()
    await waitReplica(identifier)
    const quota = JSON.parse(
      await docker([
        'inspect',
        '--format',
        '{{json .HostConfig}}',
        'openstead-project-' + identifier + '-db',
      ])
    )
    assert.equal(quota.Memory, 1024 ** 3)
    const diskRequest = await request('/projects/' + ref + '/disk', owner.access_token, 'POST', {
      attributes: { type: 'gp3', size_gb: 2, iops: 0, throughput_mbps: 0 },
    })
    assert.equal(diskRequest.status, 202, await diskRequest.clone().text())
    await primaryReady()
    const { inspectOwnedFilesystem } = await import('../src/project-block-storage.ts')
    assert.equal((await inspectOwnedFilesystem(identifier)).deviceBytes, 2 * 1024 ** 3)
    const pause = await request('/projects/' + ref + '/pause', owner.access_token, 'POST', {})
    assert.equal(pause.status, 202)
    for (let i = 0; i < 80; i++) {
      const state = await (await request('/projects/' + ref, owner.access_token)).json()
      if (state.status === 'INACTIVE') break
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.equal((await fetch(gateway, { headers })).status, 503)
    assert.equal(
      (await request('/projects/' + ref + '/restore', owner.access_token, 'POST', {})).status,
      202
    )
    await primaryReady()
    await waitReplica(identifier)
    assert.equal((await (await fetch(gateway, { headers })).json()).length, 3)
    const metrics = await request(
      '/projects/' +
        ref +
        '/infra-monitoring?databaseIdentifier=' +
        identifier +
        '&attributes=physical_replication_lag_physical_replication_lag_seconds&interval=1m',
      owner.access_token
    )
    assert.equal(metrics.status, 200, await metrics.clone().text())
    assert.ok((await metrics.json()).data.length > 0)
    const changedApi = await request(
      '/projects/' + ref + '/config/postgrest',
      owner.access_token,
      'PATCH',
      { db_schema: 'public', db_extra_search_path: 'public', db_pool: 10, max_rows: 1 }
    )
    assert.equal(changedApi.status, 200, await changedApi.clone().text())
    assert.equal(
      (await (await fetch(gateway, { headers })).json()).length,
      1,
      'replica API settings follow the primary'
    )
    assert.equal(
      (
        await request('/projects/' + ref + '/config/postgrest', owner.access_token, 'PATCH', {
          db_schema: 'public',
          db_extra_search_path: 'public',
          db_pool: 10,
          max_rows: 1000,
        })
      ).status,
      200
    )
    const removed = await v1('remove', { database_identifier: identifier })
    assert.equal(removed.status, 202)
    await waitReplica(identifier, 'REMOVED')
    assert.equal((await fetch(gateway, { headers })).status, 404)
    const primary = await fetch('http://localhost:8083/project/' + ref + '/rest/v1/f021_probe', {
      headers,
    })
    assert.equal((await primary.json()).length, 3)
    const slot = await docker([
      'exec',
      'openstead-project-' + ref + '-db',
      'psql',
      '-U',
      'openstead_admin',
      '-d',
      'postgres',
      '-Atc',
      "select count(*) from pg_replication_slots where slot_name='osr_" + identifier + "'",
    ])
    assert.equal(slot, '0')
    const held = await sql.reserve()
    await held`select pg_advisory_lock(714015)`
    let failedId
    try {
      const queued = await v1('setup', { read_replica_region: 'local' })
      assert.equal(queued.status, 202)
      failedId = (await queued.json()).identifier
      const { allocateOwnedFilesystem } = await import('../src/project-block-storage.ts')
      await allocateOwnedFilesystem(failedId, 2)
      await docker([
        'run',
        '--rm',
        '--network',
        'none',
        '--entrypoint',
        'bash',
        '-v',
        'openstead-project-' + failedId + '-data:/disk',
        'openstead-local-block-postgres:17',
        '-c',
        'printf invalid > /disk/owner',
      ])
      assert.equal(
        (await request('/projects/' + ref + '/pause', owner.access_token, 'POST', {})).status,
        409
      )
      assert.equal(
        (
          await request('/projects/' + ref + '/config/postgrest', owner.access_token, 'PATCH', {
            db_schema: 'public',
            db_extra_search_path: 'public',
            db_pool: 10,
            max_rows: 1,
          })
        ).status,
        409
      )
    } finally {
      await held`select pg_advisory_unlock(714015)`
      held.release()
    }
    for (let i = 0; i < 160; i++) {
      const [r] =
        await sql`select status,error from openstead.project_replicas where identifier=${failedId}`
      if (r.status === 'INIT_READ_REPLICA_FAILED') {
        assert.ok(r.error)
        break
      }
      await new Promise((r) => setTimeout(r, 250))
      if (i === 159) throw Error('Expected terminal replica failure')
    }
    assert.equal((await v1('remove', { database_identifier: failedId })).status, 202)
    await waitReplica(failedId, 'REMOVED')
    assert.equal(
      (
        await (
          await fetch('http://localhost:8083/project/' + ref + '/rest/v1/f021_probe', { headers })
        ).json()
      ).length,
      3
    )
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F022 Multigres HA preserves committed data through primary failure and fences cluster controls', async (t) => {
  const { haEnabled, haEligibility } = await import('../src/project-ha.ts')
  if (!haEnabled || !(await haEligibility()).available) {
    t.skip('Multigres local adapter is not configured')
    return
  }
  const { docker, removeProjectRuntime, openRuntimeSecrets } =
    await import('../src/project-runtime.ts')
  const postgres = (await import('postgres')).default
  const { runtimeApiKey } = await import('../src/project-gateway.ts')
  const owner = await createAccount('f022-owner'),
    outsider = await createAccount('f022-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-ha',
      tier: 'tier_free',
    })
  ).json()
  const eligibility = await request(
    '/organizations/' + org.slug + '/high-availability/eligibility',
    owner.access_token
  )
  assert.equal(eligibility.status, 200)
  assert.equal((await eligibility.json()).failure_domains, 1)
  assert.equal(
    (
      await request(
        '/organizations/' + org.slug + '/high-availability/eligibility',
        outsider.access_token
      )
    ).status,
    404
  )
  const creation = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F022 HA',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F022-Test-Database-42!',
    high_availability: true,
    db_sql:
      'create table public.f022_durable(id int primary key); insert into public.f022_durable values(22);',
  })
  assert.equal(creation.status, 201, await creation.clone().text())
  const { ref } = await creation.json()
  let frozen: string | undefined
  let db: ReturnType<typeof postgres> | undefined
  const container = 'openstead-project-' + ref + '-db'
  try {
    let ready = false
    for (let i = 0; i < 360; i++) {
      const p = await (await request('/projects/' + ref, owner.access_token)).json()
      if (p.status === 'ACTIVE_HEALTHY') {
        ready = true
        break
      }
      assert.notEqual(p.status, 'INIT_FAILED', 'cluster bootstrap must succeed')
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.ok(ready, 'cluster readiness deadline')
    const topologyPath = '/projects/' + ref + '/ha-admin/v1/'
    assert.equal((await request(topologyPath + 'poolers')).status, 401)
    assert.equal((await request(topologyPath + 'poolers', outsider.access_token)).status, 404)
    assert.equal(
      (await request(topologyPath + 'poolers', owner.access_token, 'POST', {})).status,
      404
    )
    const first = await (await request(topologyPath + 'poolers', owner.access_token)).json()
    assert.equal(first.poolers.length, 3)
    const primary = first.poolers.find((p: { type: string }) => p.type === 'PRIMARY')
    assert.ok(primary)
    assert.equal((await request(topologyPath + 'gateways', owner.access_token)).status, 200)
    assert.equal(
      (await request('/projects/' + ref + '/pause', owner.access_token, 'POST', {})).status,
      409
    )
    assert.equal(
      (
        await request('/projects/' + ref + '/billing/addons', owner.access_token, 'POST', {
          addon_type: 'compute_instance',
          addon_variant: 'ci_nano',
        })
      ).status,
      409
    )
    assert.equal((await request('/projects/' + ref + '/disk', owner.access_token)).status, 409)
    const [p] = await sql`select * from openstead.projects where ref=${ref}`
    const { createServer } = await import('node:http')
    let forwarded = 0
    const unrelated = createServer((_req, res) => {
      forwarded++
      res.end('{}')
    })
    await new Promise<void>((resolve) => unrelated.listen(0, '127.0.0.1', resolve))
    const address = unrelated.address()
    assert.ok(address && typeof address !== 'string')
    try {
      await sql`update openstead.projects set ha_admin_port=${address.port} where ref=${ref}`
      assert.equal((await request(topologyPath + 'poolers', owner.access_token)).status, 503)
      assert.equal(forwarded, 0, 'a stale port must never proxy another service')
    } finally {
      await sql`update openstead.projects set ha_admin_port=${p.ha_admin_port} where ref=${ref}`
      await new Promise<void>((resolve, reject) =>
        unrelated.close((error) => (error ? reject(error) : resolve()))
      )
    }
    const secret = openRuntimeSecrets(p.runtime_secrets)
    db = postgres({
      host: '127.0.0.1',
      port: p.db_port,
      username: 'openstead_admin',
      password: secret.adminPassword,
      database: 'postgres',
      max: 1,
      connect_timeout: 3,
      connection: { statement_timeout: 4000 },
    })
    assert.equal((await db`select count(*)::int as count from public.f022_durable`)[0].count, 1)
    const httpPort = Number(primary.portMap.http)
    assert.ok(Number.isInteger(httpPort) && httpPort >= 15200 && httpPort <= 15202)
    frozen = await docker([
      'exec',
      container,
      'pgrep',
      '-f',
      '^/usr/local/bin/multipooler --http-port ' + httpPort + ' ',
    ])
    assert.match(frozen, /^[0-9]+$/)
    await docker(['exec', container, 'kill', '-STOP', frozen])
    let changed = false
    for (let i = 0; i < 45; i++) {
      const current = await (await request(topologyPath + 'poolers', owner.access_token)).json()
      changed = current.poolers.some(
        (n: { id: { name: string }; type: string }) =>
          n.type === 'PRIMARY' && n.id.name !== primary.id.name
      )
      if (changed) break
      await new Promise((r) => setTimeout(r, 1000))
    }
    assert.ok(changed, 'a surviving node must become primary automatically')
    let writable = false
    for (let i = 0; i < 10; i++) {
      try {
        await db`insert into public.f022_durable values(23) on conflict do nothing`
        writable = true
        break
      } catch {
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
    assert.ok(writable, 'the original gateway must accept writes after failover')
    assert.equal((await db`select count(*)::int as count from public.f022_durable`)[0].count, 2)
    const apiKey = await runtimeApiKey(ref, 'anon', secret.jwtSecret)
    const dataApi = await fetch(
      'http://localhost:8083/project/' + ref + '/rest/v1/f022_durable?order=id',
      { headers: { apikey: apiKey } }
    )
    assert.equal(dataApi.status, 200, await dataApi.clone().text())
    assert.deepEqual(await dataApi.json(), [{ id: 22 }, { id: 23 }])
    await docker(['exec', container, 'kill', '-CONT', frozen])
    frozen = undefined
    let recovered = false
    for (let i = 0; i < 60; i++) {
      const topology = await (await request(topologyPath + 'poolers', owner.access_token)).json()
      recovered =
        topology.poolers.filter((n: { type: string }) => n.type === 'PRIMARY').length === 1 &&
        topology.poolers.every((n: { servingStatus?: string }) => n.servingStatus !== 'DISABLED')
      if (recovered) break
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.ok(recovered, 'the recovered node must rejoin without a second active primary')
    assert.equal((await request('/projects/' + ref, owner.access_token)).status, 200)
  } finally {
    if (frozen) await docker(['exec', container, 'kill', '-CONT', frozen]).catch(() => {})
    await db?.end({ timeout: 2 })
    await removeProjectRuntime(ref)
    const [removed] = await sql`select ha_admin_port from openstead.projects where ref=${ref}`
    assert.equal(removed.ha_admin_port, null)
    await sql`update openstead.projects set status='REMOVED',runtime_secrets=null where ref=${ref}`
  }
})

test('F023 table broker enforces role, project, transaction and RLS boundaries across schema and data operations', async () => {
  const { removeProjectRuntime } = await import('../src/project-runtime.ts')
  const owner = await createAccount('f023-owner'),
    reader = await createAccount('f023-reader'),
    developer = await createAccount('f023-developer'),
    outsider = await createAccount('f023-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-table-editor',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly'),(${org.id},${developer.user.id},'developer')`
  const response = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F023 Tables',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F023-Database-42!',
  })
  assert.equal(response.status, 201, await response.clone().text())
  const { ref } = await response.json()
  async function query(
    query: string,
    name = 'table-rows',
    token = owner.access_token,
    headers: Record<string, string> = {}
  ) {
    return fetch(api + '/pg-meta/' + ref + '/query?name=' + name, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ query }),
    })
  }
  async function rows(queryText: string, name = 'table-rows', token = owner.access_token) {
    const r = await query(queryText, name, token)
    assert.equal(r.status, 200, await r.clone().text())
    return r.json()
  }
  try {
    let healthy = false
    let status = 'COMING_UP'
    for (let i = 0; i < 120; i++) {
      const p = await (await request('/projects/' + ref, owner.access_token)).json()
      status = p.status
      if (p.status === 'ACTIVE_HEALTHY') {
        healthy = true
        break
      }
      if (['ACTIVE_UNHEALTHY', 'INIT_FAILED'].includes(p.status)) break
      await new Promise((r) => setTimeout(r, 500))
    }
    if (!healthy) {
      const [state] =
        await sql`select provisioning_step,initialization_error from openstead.projects where ref=${ref}`
      assert.fail(
        `Project did not become healthy (status: ${status}, step: ${state?.provisioning_step}, error: ${state?.initialization_error})`
      )
    }
    assert.equal((await query('select 1', 'tables', outsider.access_token)).status, 404)
    assert.equal(
      (await query('create table public.nope(id int)', 'tables', reader.access_token)).status,
      403
    )
    assert.equal(
      (
        await query(
          'with x as (delete from public.nope returning *) select * from x',
          'tables',
          reader.access_token
        )
      ).status,
      403
    )
    await rows(
      'BEGIN; create schema f023; create table f023.items(id bigint generated by default as identity primary key,label text unique,amount int); COMMIT;',
      'table-create-with-columns',
      developer.access_token
    )
    await rows(
      "insert into f023.items(label,amount) values('Nigeria',220),('Ghana',33),('Kenya',55) returning *",
      'table-row-create',
      developer.access_token
    )
    assert.deepEqual(
      await rows(
        'select label from f023.items where amount>40 order by amount desc limit 1 offset 1'
      ),
      [{ label: 'Kenya' }]
    )
    assert.equal(
      (
        await rows(
          'select count(*)::bigint as count from f023.items',
          'table-rows-count',
          reader.access_token
        )
      )[0].count,
      3
    )
    const estimated = await rows(
      `CREATE OR REPLACE FUNCTION pg_temp.count_estimate(query text)
       RETURNS integer LANGUAGE plpgsql AS $$
       DECLARE plan jsonb;
       BEGIN
         EXECUTE 'EXPLAIN (FORMAT JSON)' || query INTO plan;
         RETURN plan->0->'Plan'->'Plan Rows';
       END;
       $$;
       SELECT pg_temp.count_estimate('SELECT * FROM f023.items') AS count`,
      'table-rows-count'
    )
    assert.equal(typeof estimated[0].count, 'number')
    const explained = await rows(
      'EXPLAIN (FORMAT JSON) SELECT * FROM f023.items',
      'preflight-check',
      reader.access_token
    )
    assert.ok(explained[0]['QUERY PLAN'])
    assert.equal(
      (
        await query(
          'EXPLAIN ANALYZE DELETE FROM f023.items',
          'preflight-check',
          reader.access_token
        )
      ).status,
      403
    )
    await rows(
      "alter table f023.items add column notes text default 'new'; comment on column f023.items.notes is 'Test note'",
      'column-create'
    )
    await rows(
      "update f023.items set notes='updated' where label='Ghana' returning notes",
      'table-row-update'
    )
    assert.deepEqual(await rows("select notes from f023.items where label='Ghana'"), [
      { notes: 'updated' },
    ])
    const broken = await query(
      "insert into f023.items(label) values('must roll back'); insert into f023.items(label) values('Ghana')",
      'table-rows-insert-batch'
    )
    assert.equal(broken.status, 400)
    assert.equal(
      (await rows("select count(*)::int as count from f023.items where label='must roll back'"))[0]
        .count,
      0
    )
    assert.equal(
      (
        await query(
          "select set_config('transaction_read_only','off',true); delete from f023.items",
          'tables',
          reader.access_token
        )
      ).status,
      403
    )
    assert.equal(
      (
        await query(
          'COMMIT; DELETE FROM f023.items; BEGIN; SELECT 1',
          'tables',
          reader.access_token
        )
      ).status,
      403
    )
    assert.equal(
      (await query('set session authorization openstead_admin; select 1', 'table-rows')).status,
      400
    )
    await rows(
      'alter table f023.items enable row level security; grant usage on schema f023 to anon; grant select on f023.items to anon',
      'table-update'
    )
    assert.deepEqual(
      await rows(
        'set local role anon; select 1 as "ROLE_IMPERSONATION_NO_RESULTS"; select * from f023.items'
      ),
      []
    )
    assert.equal((await rows('select count(*)::int as count from f023.items'))[0].count, 3)
    const cancelledAt = Date.now()
    const cancelled = await query(
      "select set_config('statement_timeout','0',true); select pg_sleep(20)"
    )
    assert.equal(cancelled.status, 400)
    assert.ok(
      Date.now() - cancelledAt < 9000,
      'the broker must enforce its deadline even when SQL disables the database timeout'
    )
    const malformed = await query('select 1', 'table-rows', owner.access_token, {
      'x-connection-encrypted': 'openstead-primary:00000000000000000000',
    })
    assert.equal(malformed.status, 400)
    await rows(
      "insert into f023.items(label,amount) select 'Imported '||g,g from generate_series(1,1500) g",
      'table-rows-insert-batch'
    )
    assert.equal((await rows('select count(*)::int as count from f023.items'))[0].count, 1503)
    assert.equal(
      (await rows('select 9007199254740993::bigint as value'))[0].value,
      '9007199254740993'
    )
    await rows('delete from f023.items where amount<40 returning id', 'table-row-delete')
    await rows('alter table f023.items rename column notes to details', 'column-update')
    await rows('alter table f023.items drop column details', 'column-delete')
    await rows('truncate f023.items restart identity', 'table-row-truncate')
    assert.equal((await rows('select count(*)::int as count from f023.items'))[0].count, 0)
    await rows('drop table f023.items; drop schema f023', 'table-delete')
    assert.deepEqual(await rows("select to_regclass('f023.items') as table"), [{ table: null }])
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await query('select 1')).status, 403)
    await sql`update openstead.organizations set mfa_enforced=false where id=${org.id}`
  } finally {
    await removeProjectRuntime(ref)
    await sql`update openstead.projects set status='REMOVED',runtime_secrets=null where ref=${ref}`
  }
})

test('F024 SQL execution, cancellation, history, snippets and folders enforce account and project boundaries', async () => {
  const { removeProjectRuntime } = await import('../src/project-runtime.ts')
  const owner = await createAccount('f024-owner'),
    reader = await createAccount('f024-reader'),
    outsider = await createAccount('f024-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-sql-editor',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  const createdProject = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F024 SQL',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F024-Database-42!',
  })
  assert.equal(createdProject.status, 201, await createdProject.clone().text())
  const { ref } = await createdProject.json()
  async function editor(
    query: string,
    token = owner.access_token,
    id = randomUUID(),
    name = 'sql-editor'
  ) {
    return fetch(api + '/pg-meta/' + ref + '/query?name=' + name, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'x-openstead-query-id': id,
      },
      body: JSON.stringify({ query }),
    })
  }
  async function rows(query: string, token = owner.access_token) {
    const r = await editor(query, token)
    assert.equal(r.status, 200, await r.clone().text())
    return r.json()
  }
  try {
    let healthy = false
    for (let i = 0; i < 120; i++) {
      const p = await (await request('/projects/' + ref, owner.access_token)).json()
      if (p.status === 'ACTIVE_HEALTHY') {
        healthy = true
        break
      }
      if (p.status === 'INIT_FAILED') break
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.ok(healthy, 'SQL test project becomes healthy')
    assert.equal((await editor('select 1', outsider.access_token)).status, 404)
    assert.equal((await editor('create table blocked(id int)', reader.access_token)).status, 403)
    await rows(
      "begin; create table f024_items(id int primary key,label text); insert into f024_items values(1,'saved'); commit;"
    )
    await rows('create view f024_view as select * from f024_items')
    await rows('select 24 as value into public.f024_copy')
    assert.deepEqual(await rows('select * from f024_copy', reader.access_token), [{ value: 24 }])
    assert.equal(
      (await editor('select 24 into public.blocked_copy', reader.access_token)).status,
      403
    )
    assert.deepEqual(await rows('select * from f024_view', reader.access_token), [
      { id: 1, label: 'saved' },
    ])
    await rows("create function public.f024_value() returns int language sql as 'select 24'")
    assert.deepEqual(await rows('select f024_value() as value'), [{ value: 24 }])
    assert.equal(
      (
        await editor(
          "insert into f024_items values(2,'rollback'); select missing_column from f024_items"
        )
      ).status,
      400
    )
    assert.deepEqual(await rows('select count(*)::int as count from f024_items'), [{ count: 1 }])
    assert.equal((await editor('set session authorization openstead_admin;select 1')).status, 400)
    assert.equal((await editor("copy f024_items to program 'echo blocked'")).status, 400)
    assert.equal((await editor('select generate_series(1,10001)')).status, 413)
    assert.ok((await rows('explain (format json) select * from f024_items'))[0]['QUERY PLAN'])
    const runningId = randomUUID(),
      running = editor('select pg_sleep(10)', owner.access_token, runningId)
    await new Promise((r) => setTimeout(r, 500))
    assert.equal(
      (await editor('select 1', reader.access_token, runningId, 'cancel-editor-query')).status,
      404
    )
    assert.equal(
      (await editor('select 1', owner.access_token, runningId, 'cancel-editor-query')).status,
      200
    )
    const cancelled = await running
    assert.equal(cancelled.status, 400)
    assert.equal((await cancelled.json()).code, '57014')
    const historyResponse = await request('/projects/' + ref + '/sql/history', owner.access_token)
    assert.equal(historyResponse.status, 200, await historyResponse.clone().text())
    const history = await historyResponse.json()
    assert.ok(history.some((r: { status: string }) => r.status === 'cancelled'))
    assert.equal(
      (await (await request('/projects/' + ref + '/sql/history', reader.access_token)).json()).some(
        (r: { query: string }) => r.query.includes('pg_sleep')
      ),
      false
    )
    assert.equal(
      (await request('/projects/' + ref + '/content?type=report', owner.access_token)).status,
      503
    )
    const folder = await (
      await request('/projects/' + ref + '/content/folders', owner.access_token, 'POST', {
        name: 'Folder',
      })
    ).json()
    assert.ok(folder.id)
    const id = randomUUID(),
      payload = {
        id,
        name: 'Private SQL',
        type: 'sql',
        visibility: 'user',
        folder_id: folder.id,
        content: { sql: 'select 24 as value;', schema_version: '1.0', content_id: randomUUID() },
      }
    const save = await request('/projects/' + ref + '/content', owner.access_token, 'PUT', payload)
    assert.equal(save.status, 200, await save.clone().text())
    assert.equal((await save.json()).owner_id, folder.owner_id)
    assert.equal(
      (await request('/projects/' + ref + '/content/item/' + id, reader.access_token)).status,
      404
    )
    assert.equal(
      (await request('/projects/' + ref + '/content/item/' + id, outsider.access_token)).status,
      404
    )
    const folderRows = await (
      await request('/projects/' + ref + '/content/folders/' + folder.id, owner.access_token)
    ).json()
    assert.equal(folderRows.data.contents[0].id, id)
    assert.equal(
      'content' in folderRows.data.contents[0],
      false,
      'Folder listings must contain metadata only so SQL is loaded through the branded content boundary'
    )
    const renamed = await request('/projects/' + ref + '/content', owner.access_token, 'PUT', {
      ...payload,
      name: 'Renamed query',
      status: 'saved',
      inserted_at: new Date().toISOString(),
    })
    assert.equal(renamed.status, 200, await renamed.clone().text())
    assert.equal(
      (
        await request('/projects/' + ref + '/content', owner.access_token, 'PUT', {
          ...payload,
          visibility: 'project',
          favorite: true,
        })
      ).status,
      200
    )
    assert.equal(
      (await request('/projects/' + ref + '/content/item/' + id, reader.access_token)).status,
      200
    )
    assert.equal(
      (await request('/projects/' + ref + '/content', reader.access_token, 'PUT', payload)).status,
      404
    )
    assert.deepEqual(
      await (
        await request('/projects/' + ref + '/content?ids=' + id, reader.access_token, 'DELETE')
      ).json(),
      []
    )
    const count = await (
      await request('/projects/' + ref + '/content/count', owner.access_token)
    ).json()
    assert.equal(count.shared, 1)
    assert.equal(count.favorites, 1)
    assert.equal(
      (
        await request(
          '/projects/' + ref + '/content/folders/' + folder.id,
          owner.access_token,
          'PATCH',
          { name: 'Renamed', parentId: folder.id }
        )
      ).status,
      400
    )
    assert.equal(
      (
        await request(
          '/projects/' + ref + '/content/folders/' + folder.id,
          owner.access_token,
          'PATCH',
          { name: 'Renamed' }
        )
      ).status,
      200
    )
    await request(
      '/projects/' + ref + '/content/folders?ids=' + folder.id,
      owner.access_token,
      'DELETE'
    )
    assert.equal(
      (await (await request('/projects/' + ref + '/content/item/' + id, owner.access_token)).json())
        .folder_id,
      null
    )
    assert.equal(
      (
        await (
          await request('/projects/' + ref + '/content?ids=' + id, owner.access_token, 'DELETE')
        ).json()
      )[0].id,
      id
    )
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await request('/projects/' + ref + '/content', owner.access_token)).status, 403)
    assert.equal((await editor('select 1')).status, 403)
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F025 schema introspection exposes relationships and policies only within the authorized project', async () => {
  const { removeProjectRuntime } = await import('../src/project-runtime.ts')
  const owner = await createAccount('f025-owner'),
    reader = await createAccount('f025-reader'),
    outsider = await createAccount('f025-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-schema-graph',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  const response = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F025 Schemas',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F025-Database-42!',
  })
  assert.equal(response.status, 201, await response.clone().text())
  const { ref } = await response.json()
  async function query(query: string, name: string, token = owner.access_token) {
    return fetch(api + '/pg-meta/' + ref + '/query?name=' + name, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'x-openstead-query-id': randomUUID(),
      },
      body: JSON.stringify({ query }),
    })
  }
  try {
    let healthy = false
    for (let i = 0; i < 120; i++) {
      const p = await (await request('/projects/' + ref, owner.access_token)).json()
      if (p.status === 'ACTIVE_HEALTHY') {
        healthy = true
        break
      }
      if (p.status === 'INIT_FAILED') break
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.ok(healthy)
    const create = await query(
      'create schema publishing;create schema empty_graph;create table publishing.parent(a int,b int,primary key(a,b));create table public.child(id int primary key,a int,b int,parent_id int references public.child(id),foreign key(a,b) references publishing.parent(a,b));alter table public.child enable row level security;create policy graph_read on public.child for select to anon using(true);',
      'sql-editor'
    )
    assert.equal(create.status, 200, await create.clone().text())
    const introspection = await query(
      "select conname,cardinality(conkey) as columns from pg_constraint where contype='f' and conrelid='public.child'::regclass order by columns",
      'tables-infinite',
      reader.access_token
    )
    assert.equal(introspection.status, 200)
    assert.deepEqual(
      (await introspection.json()).map((r: { columns: number }) => r.columns),
      [1, 2]
    )
    const policySql =
      "select policyname from pg_policies where schemaname='public' and tablename='child'"
    const policies = await query(policySql, 'policies', reader.access_token)
    assert.equal(policies.status, 200)
    assert.deepEqual(await policies.json(), [{ policyname: 'graph_read' }])
    assert.equal((await query(policySql, 'policies', outsider.access_token)).status, 404)
    assert.equal(
      (await query('drop table public.child', 'policies', reader.access_token)).status,
      403
    )
    assert.equal((await query('select 1', 'policies', reader.access_token)).status, 200)
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await query(policySql, 'policies')).status, 403)
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F026 database object lifecycle enforces roles, isolation and MFA', async () => {
  const { removeProjectRuntime } = await import('../src/project-runtime.ts')
  const owner = await createAccount('f026-owner'),
    reader = await createAccount('f026-reader'),
    outsider = await createAccount('f026-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-database-objects',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  const response = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F026 Database Objects',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F026-Database-42!',
  })
  assert.equal(response.status, 201, await response.clone().text())
  const { ref } = await response.json()
  async function query(query: string, name: string, token = owner.access_token) {
    return fetch(api + '/pg-meta/' + ref + '/query?name=' + name, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'x-openstead-query-id': randomUUID(),
      },
      body: JSON.stringify({ query }),
    })
  }
  try {
    let healthy = false
    for (let i = 0; i < 120; i++) {
      const p = await (await request('/projects/' + ref, owner.access_token)).json()
      if (p.status === 'ACTIVE_HEALTHY') {
        healthy = true
        break
      }
      if (p.status === 'INIT_FAILED') break
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.ok(healthy)
    const seed = await query(
      "create table public.items(id int primary key, label text);insert into public.items values(1,'one');create view public.items_view as select * from public.items;create materialized view public.items_snapshot as select * from public.items;",
      'sql-editor'
    )
    assert.equal(seed.status, 200, await seed.clone().text())
    for (const [name, ddl] of [
      [
        'database-function-create',
        "create function public.answer() returns int language sql as 'select 26'",
      ],
      [
        'database-function-update',
        "create or replace function public.answer() returns int language sql as 'select 27'",
      ],
      ['index-create', 'create index items_label_idx on public.items(label)'],
      ['enumerated-type-create', "create type public.item_status as enum ('draft','ready')"],
      ['enumerated-type-update', "alter type public.item_status add value 'archived'"],
      [
        'publication-create',
        "create publication item_changes for table public.items with(publish='insert')",
      ],
      ['publication-update', "alter publication item_changes set(publish='insert,update')"],
    ]) {
      assert.equal((await query(ddl, name, reader.access_token)).status, 403, name)
      const result = await query(ddl, name)
      assert.equal(result.status, 200, name + ': ' + (await result.clone().text()))
    }
    const answer = await query('select public.answer() as answer', 'database-functions')
    assert.deepEqual(await answer.json(), [{ answer: 27 }])
    for (const name of [
      'database-functions',
      'indexes',
      'publications',
      'view-definition',
      'types',
    ]) {
      assert.equal((await query('select 1', name, reader.access_token)).status, 200, name)
      assert.equal((await query('select 1', name, outsider.access_token)).status, 404, name)
    }
    const invalid = await query('create index missing_idx on public.not_here(id)', 'index-create')
    assert.equal(invalid.status, 400)
    for (const [name, ddl] of [
      ['functions-delete', 'drop function public.answer()'],
      ['index-delete', 'drop index public.items_label_idx'],
      ['view-delete', 'drop view public.items_view'],
      ['materialized-view-delete', 'drop materialized view public.items_snapshot'],
      ['enumerated-type-delete', 'drop type public.item_status'],
    ]) {
      assert.equal((await query(ddl, name, reader.access_token)).status, 403, name)
      const result = await query(ddl, name)
      assert.equal(result.status, 200, name + ': ' + (await result.clone().text()))
    }
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await query('select 1', 'database-functions')).status, 403)
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F027 database access controls enforce RLS, grants, ownership and managed-role boundaries', async () => {
  const { removeProjectRuntime } = await import('../src/project-runtime.ts')
  const owner = await createAccount('f027-owner'),
    reader = await createAccount('f027-reader'),
    outsider = await createAccount('f027-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-access-controls',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  const response = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F027 Database Objects',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F027-Database-42!',
  })
  assert.equal(response.status, 201, await response.clone().text())
  const { ref } = await response.json()
  async function query(query: string, name: string, token = owner.access_token) {
    return fetch(api + '/pg-meta/' + ref + '/query?name=' + name, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'x-openstead-query-id': randomUUID(),
      },
      body: JSON.stringify({ query }),
    })
  }
  try {
    let healthy = false
    for (let i = 0; i < 120; i++) {
      const p = await (await request('/projects/' + ref, owner.access_token)).json()
      if (p.status === 'ACTIVE_HEALTHY') {
        healthy = true
        break
      }
      if (p.status === 'INIT_FAILED') break
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.ok(healthy)
    async function success(queryText: string, name: string) {
      const response = await query(queryText, name)
      assert.equal(response.status, 200, name + ': ' + (await response.clone().text()))
      return response.json()
    }
    await success(
      "create table public.items(id int primary key,label text,secret text);insert into public.items values(1,'one','private'),(2,'two','private');alter table public.items enable row level security;grant select on public.items to anon",
      'table-create'
    )
    assert.deepEqual(
      await success('set local role anon;select id from public.items order by id', 'table-editor'),
      []
    )
    for (const [name, ddl] of [
      ['roles-create', 'create role f027_reader nologin'],
      ['roles-update', 'alter role f027_reader noinherit'],
      [
        'database-policy-create',
        'create policy visible on public.items for select to anon using(id=1)',
      ],
      ['table-privileges-grant', 'grant select on public.items to f027_reader'],
      ['table-privileges-revoke', 'revoke select on public.items from f027_reader'],
      ['column-privileges-grant', 'grant select(id,label) on public.items to f027_reader'],
      ['column-privileges-revoke', 'revoke select(label) on public.items from f027_reader'],
    ]) {
      assert.equal((await query(ddl, name, reader.access_token)).status, 403, name)
      await success(ddl, name)
    }
    assert.deepEqual(
      await success('set local role anon;select id from public.items order by id', 'table-editor'),
      [{ id: 1 }]
    )
    await success('alter policy visible on public.items using(id=2)', 'database-policy-update')
    assert.deepEqual(
      await success('set local role anon;select id from public.items order by id', 'table-editor'),
      [{ id: 2 }]
    )
    await success('drop policy visible on public.items', 'policy-delete')
    assert.deepEqual(
      await success('set local role anon;select id from public.items', 'table-editor'),
      []
    )
    const [privileges] = await success(
      "select has_column_privilege('f027_reader','public.items','id','select') as id,has_column_privilege('f027_reader','public.items','label','select') as label",
      'column-privileges'
    )
    assert.deepEqual(privileges, { id: true, label: false })
    const { default: postgres } = await import('postgres')
    const [{ db_port }] = await sql`select db_port from openstead.projects where ref=${ref}`
    const firstPassword = randomBytes(24).toString('hex')
    const secondPassword = randomBytes(24).toString('hex')
    await success(
      `alter role f027_reader login password '${firstPassword}';grant connect on database postgres to f027_reader`,
      'roles-update'
    )
    async function connectAsReader(password: string) {
      const db = postgres({
        host: '127.0.0.1',
        port: db_port,
        username: 'f027_reader',
        password,
        database: 'postgres',
        connect_timeout: 2,
        max: 1,
      })
      try {
        return await db`select current_user as role`
      } finally {
        await db.end()
      }
    }
    assert.equal((await connectAsReader(firstPassword))[0].role, 'f027_reader')
    await success(`alter role f027_reader password '${secondPassword}'`, 'roles-update')
    await assert.rejects(connectAsReader(firstPassword))
    assert.equal((await connectAsReader(secondPassword))[0].role, 'f027_reader')
    await success(
      'alter role f027_reader nologin;revoke connect on database postgres from f027_reader',
      'roles-update'
    )
    await assert.rejects(connectAsReader(secondPassword))
    await success(
      'grant f027_reader to postgres with set true, inherit true;grant create on schema public to f027_reader;alter table public.items owner to f027_reader',
      'table-owner-update'
    )
    assert.deepEqual(
      await success(
        "select tableowner from pg_tables where schemaname='public' and tablename='items'",
        'table-editor'
      ),
      [{ tableowner: 'f027_reader' }]
    )
    await success(
      'alter table public.items owner to postgres;revoke create on schema public from f027_reader;revoke select(id) on public.items from f027_reader',
      'table-owner-update'
    )
    await success('drop role f027_reader', 'roles-delete')
    for (const statement of [
      'create role escaped superuser',
      'grant openstead_admin to postgres',
      "alter role openstead_admin password 'blocked'",
      'drop role openstead_admin',
      'grant pg_read_server_files to postgres',
    ]) {
      assert.equal((await query(statement, 'roles-create')).status, 400, statement)
    }
    for (const name of ['database-roles', 'policies', 'table-privileges', 'column-privileges']) {
      assert.equal((await query('select 1', name, reader.access_token)).status, 200, name)
      assert.equal((await query('select 1', name, outsider.access_token)).status, 404, name)
    }
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await query('select 1', 'database-functions')).status, 403)
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F028 triggers and trusted extensions preserve project and maintenance boundaries', async () => {
  const { removeProjectRuntime } = await import('../src/project-runtime.ts')
  const owner = await createAccount('f028-owner'),
    reader = await createAccount('f028-reader'),
    outsider = await createAccount('f028-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-triggers-extensions',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  const response = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F028 Database Objects',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F028-Database-42!',
  })
  assert.equal(response.status, 201, await response.clone().text())
  const { ref } = await response.json()
  async function query(query: string, name: string, token = owner.access_token) {
    return fetch(api + '/pg-meta/' + ref + '/query?name=' + name, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'x-openstead-query-id': randomUUID(),
      },
      body: JSON.stringify({ query }),
    })
  }
  try {
    let healthy = false
    for (let i = 0; i < 120; i++) {
      const p = await (await request('/projects/' + ref, owner.access_token)).json()
      if (p.status === 'ACTIVE_HEALTHY') {
        healthy = true
        break
      }
      if (p.status === 'INIT_FAILED') break
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.ok(healthy)
    async function success(queryText: string, name: string) {
      const response = await query(queryText, name)
      assert.equal(response.status, 200, name + ': ' + (await response.clone().text()))
      return response.json()
    }
    await success(
      'create schema f028;create table f028.items(id int,label text);create table f028.audit(actor text);create function f028.normalize() returns trigger language plpgsql as $$begin new.label:=upper(new.label);return new;end$$',
      'sql-editor'
    )
    const triggerSql =
      'create trigger normalize before insert on f028.items for each row execute function f028.normalize()'
    assert.equal((await query(triggerSql, 'trigger-create', reader.access_token)).status, 403)
    await success(triggerSql, 'trigger-create')
    await success("insert into f028.items values(1,'one')", 'table-row-insert')
    assert.deepEqual(await success('select label from f028.items', 'table-editor'), [
      { label: 'ONE' },
    ])
    await success('alter table f028.items disable trigger normalize', 'trigger-update')
    await success("insert into f028.items values(2,'two')", 'table-row-insert')
    assert.deepEqual(await success('select label from f028.items order by id', 'table-editor'), [
      { label: 'ONE' },
      { label: 'two' },
    ])
    await success('alter table f028.items enable trigger normalize', 'trigger-update')
    const eventSql =
      "create function f028.audit_ddl() returns event_trigger language plpgsql as $$begin insert into f028.audit values(current_user);end$$;create event trigger f028_audit on ddl_command_end when tag in ('CREATE TABLE') execute function f028.audit_ddl()"
    assert.equal((await query(eventSql, 'event-trigger-create', reader.access_token)).status, 403)
    await success(eventSql, 'event-trigger-create')
    assert.equal(
      (
        await query(
          `select openstead_management.manage_event_trigger('{"kind":"drop","name":"f028_audit"}'::jsonb)`,
          'database-event-triggers',
          reader.access_token
        )
      ).status,
      400
    )
    await success('create table f028.user_created(id int)', 'table-create')
    assert.deepEqual(await success('select actor from f028.audit', 'table-editor'), [
      { actor: 'postgres' },
    ])
    const { default: postgres } = await import('postgres')
    const { openRuntimeSecrets } = await import('../src/project-runtime.ts')
    const [p] = await sql`select db_port,runtime_secrets from openstead.projects where ref=${ref}`
    const admin = postgres({
      host: '127.0.0.1',
      port: p.db_port,
      username: 'openstead_admin',
      password: openRuntimeSecrets(p.runtime_secrets).adminPassword,
      database: 'postgres',
      max: 1,
    })
    try {
      assert.equal((await admin`show event_triggers`)[0].event_triggers, 'off')
      await admin`create table f028.platform_created(id int)`
      assert.equal((await admin`select count(*) from f028.audit`)[0].count, '1')
      await admin.unsafe(
        'create function f028.managed_fn() returns event_trigger language plpgsql as $$begin end$$;create event trigger f028_managed on ddl_command_end execute function f028.managed_fn()'
      )
      assert.equal(
        (
          await query(
            'create event trigger f028_copy_managed on ddl_command_end execute function f028.managed_fn()',
            'event-trigger-create'
          )
        ).status,
        400
      )
      assert.equal(
        (await query('drop event trigger f028_managed', 'event-trigger-delete')).status,
        400
      )
      await admin`drop event trigger f028_managed`
    } finally {
      await admin.end()
    }
    const failed = await query(
      'create function f028.rollback_fn() returns event_trigger language plpgsql as $$begin end$$;create event trigger f028_rollback on ddl_command_end execute function f028.rollback_fn();select 1/0',
      'event-trigger-create'
    )
    assert.equal(failed.status, 400)
    assert.deepEqual(
      await success(
        "select exists(select 1 from pg_event_trigger where evtname='f028_rollback') as present",
        'database-event-triggers'
      ),
      [{ present: false }]
    )
    await success('alter event trigger f028_audit disable', 'event-trigger-create')
    await success('drop event trigger f028_audit', 'event-trigger-delete')
    await success('create extension citext with schema f028', 'extension-create')
    assert.deepEqual(
      await success(
        "select 'Openstead'::f028.citext OPERATOR(f028.=) 'openstead'::f028.citext as equal",
        'database-extensions'
      ),
      [{ equal: true }]
    )
    assert.equal(
      (await query("create extension unaccent version 'does-not-exist'", 'extension-create'))
        .status,
      400
    )
    await success('drop extension citext', 'extension-delete')
    await success('drop trigger normalize on f028.items', 'trigger-delete')
    for (const name of ['triggers', 'database-event-triggers', 'database-extensions']) {
      assert.equal((await query('select 1', name, reader.access_token)).status, 200, name)
      assert.equal((await query('select 1', name, outsider.access_token)).status, 404, name)
    }
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await query('select 1', 'database-extensions')).status, 403)
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F029 connection endpoints enforce pooling, TLS, networks, timeouts and password rotation', async () => {
  const postgres = (await import('postgres')).default
  const { openRuntimeSecrets, removeProjectRuntime } = await import('../src/project-runtime.ts')
  const owner = await createAccount('f029-owner'),
    reader = await createAccount('f029-reader'),
    outsider = await createAccount('f029-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-connections',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  const created = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F029 Connections',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F029-Original-Database-42!',
  })
  assert.equal(created.status, 201, await created.clone().text())
  const { ref } = await created.json(),
    root = 'http://localhost:8083'
  async function call(path: string, method = 'GET', body?: object, token = owner.access_token) {
    return fetch(root + path.replace('{ref}', ref), {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
  }
  async function ok(path: string, method = 'GET', body?: object) {
    const r = await call(path, method, body)
    assert.equal(r.status, 200, await r.clone().text())
    return r.json()
  }
  const poolPath = '/platform/projects/{ref}/config/pgbouncer',
    sslPath = '/v1/projects/{ref}/ssl-enforcement',
    netPath = '/v1/projects/{ref}/network-restrictions/apply',
    pgPath = '/v1/projects/{ref}/config/database/postgres'
  try {
    let ready = false
    for (let i = 0; i < 120; i++) {
      const p = await (await request('/projects/' + ref, owner.access_token)).json()
      if (p.status === 'ACTIVE_HEALTHY') {
        ready = true
        break
      }
      if (p.status === 'INIT_FAILED') break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    assert.ok(ready, 'Project provisioning must initialize connection endpoints')
    let pool = await ok(poolPath)
    const [p] = await sql`select * from openstead.projects where ref=${ref}`
    const secret = openRuntimeSecrets(p.runtime_secrets)
    const settings = await (
      await request('/projects/' + ref + '/settings', owner.access_token)
    ).json()
    const ca = await (await fetch(root + `/project/${ref}/database-ca.crt`)).text()
    assert.match(ca, /BEGIN CERTIFICATE/)
    async function connect(
      port: number,
      password = secret.password,
      tls = false,
      user = 'postgres'
    ) {
      const db = postgres({
        host: '127.0.0.1',
        port,
        database: 'postgres',
        username: user,
        password,
        max: 1,
        prepare: false,
        connect_timeout: 2,
        ssl: tls ? { ca, rejectUnauthorized: true } : false,
      })
      try {
        return await db`select current_user as role`
      } finally {
        await db.end({ timeout: 1 })
      }
    }
    for (const port of [pool.db_port, settings.db_port]) {
      assert.equal((await connect(port))[0].role, 'postgres')
      assert.equal((await connect(port, secret.password, true))[0].role, 'postgres')
    }
    async function managementQuery(query: string) {
      const response = await fetch(api + '/pg-meta/' + ref + '/query?name=sql-editor', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + owner.access_token,
          'Content-Type': 'application/json',
          'x-openstead-query-id': randomUUID(),
        },
        body: JSON.stringify({ query }),
      })
      assert.equal(response.status, 200, await response.clone().text())
      return response.json()
    }
    await managementQuery(
      "create role f029_login login password 'F029-Custom-Original-42!';grant connect on database postgres to f029_login"
    )
    assert.equal(
      (await connect(pool.db_port, 'F029-Custom-Original-42!', false, 'f029_login'))[0].role,
      'f029_login'
    )
    await managementQuery("alter role f029_login password 'F029-Custom-Rotated-42!'")
    await assert.rejects(connect(pool.db_port, 'F029-Custom-Original-42!', false, 'f029_login'))
    assert.equal(
      (await connect(pool.db_port, 'F029-Custom-Rotated-42!', false, 'f029_login'))[0].role,
      'f029_login'
    )
    for (const query of [
      "alter role openstead_pooler password 'Forbidden-Managed-42!'",
      'grant openstead_pooler to postgres',
      "select * from openstead_management.lookup_pool_user('postgres')",
    ]) {
      const rejected = await fetch(api + '/pg-meta/' + ref + '/query?name=sql-editor', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + owner.access_token,
          'Content-Type': 'application/json',
          'x-openstead-query-id': randomUUID(),
        },
        body: JSON.stringify({ query }),
      })
      assert.equal(
        rejected.status,
        400,
        'Customer SQL must not access the pooler authentication role or password hashes'
      )
    }
    await managementQuery('alter role f029_login nologin')
    await assert.rejects(connect(pool.db_port, 'F029-Custom-Rotated-42!', false, 'f029_login'))
    pool = await ok(poolPath, 'PATCH', { default_pool_size: 3 })
    assert.equal(pool.default_pool_size, 3)
    assert.equal((await ok(poolPath)).default_pool_size, 3)
    const clients = Array.from({ length: 8 }, () =>
      postgres({
        host: '127.0.0.1',
        port: pool.db_port,
        database: 'postgres',
        username: 'postgres',
        password: secret.password,
        prepare: false,
        max: 1,
        connect_timeout: 3,
      })
    )
    try {
      const results = await Promise.all(
        clients.map((db) => db`select pg_backend_pid() as pid,pg_sleep(0.05)`)
      )
      assert.ok(
        new Set(results.map((r) => r[0].pid)).size <= 3,
        'Pool size must limit actual server connections'
      )
    } finally {
      await Promise.all(clients.map((db) => db.end({ timeout: 1 })))
    }
    await ok(sslPath, 'PUT', { requestedConfig: { database: true } })
    assert.equal((await ok(sslPath)).currentConfig.database, true)
    for (const port of [pool.db_port, settings.db_port]) {
      await assert.rejects(connect(port))
      assert.equal((await connect(port, secret.password, true))[0].role, 'postgres')
    }
    await ok(netPath, 'POST', { dbAllowedCidrs: ['203.0.113.0/24'], dbAllowedCidrsV6: [] })
    await assert.rejects(connect(pool.db_port, secret.password, true))
    assert.equal((await ok('/v1/projects/{ref}/network-restrictions')).status, 'applied')
    const management = await fetch(api + '/pg-meta/' + ref + '/query?name=sql-editor', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + owner.access_token,
        'Content-Type': 'application/json',
        'x-openstead-query-id': randomUUID(),
      },
      body: JSON.stringify({ query: 'select current_user' }),
    })
    assert.equal(management.status, 200, 'Network restrictions must not lock out management SQL')
    await ok(netPath, 'POST', { dbAllowedCidrs: ['0.0.0.0/0'], dbAllowedCidrsV6: ['::/0'] })
    assert.equal((await connect(pool.db_port, secret.password, true))[0].role, 'postgres')
    await ok(pgPath, 'PUT', {
      statement_timeout: 125,
      idle_in_transaction_session_timeout: 1000,
      log_connections: true,
      log_disconnections: true,
    })
    const cfg = await ok(pgPath)
    assert.equal(cfg.statement_timeout, 125)
    assert.equal(cfg.idle_in_transaction_session_timeout, 1000)
    const timeout = postgres({
      host: '127.0.0.1',
      port: pool.db_port,
      ssl: { ca, rejectUnauthorized: true },
      username: 'postgres',
      password: secret.password,
      database: 'postgres',
      max: 1,
      connect_timeout: 2,
    })
    try {
      await assert.rejects(timeout`select pg_sleep(1)`, /statement timeout/)
    } finally {
      await timeout.end({ timeout: 1 })
    }
    const newPassword = 'F029-Rotated-' + randomBytes(18).toString('hex')
    await ok('/platform/projects/{ref}/db-password', 'PATCH', { password: newPassword })
    await assert.rejects(connect(pool.db_port, secret.password, true))
    assert.equal((await connect(pool.db_port, newPassword, true))[0].role, 'postgres')
    assert.equal((await connect(settings.db_port, newPassword, true))[0].role, 'postgres')
    for (const [path, method, body] of [
      [poolPath, 'PATCH', { default_pool_size: 4 }],
      [sslPath, 'PUT', { requestedConfig: { database: false } }],
      [netPath, 'POST', { dbAllowedCidrs: [], dbAllowedCidrsV6: [] }],
      ['/platform/projects/{ref}/db-password', 'PATCH', { password: 'Forbidden-Password-42!' }],
      [pgPath, 'PUT', { log_connections: false }],
    ] as const) {
      assert.equal((await call(path, method, body, reader.access_token)).status, 403)
      assert.equal((await call(path, method, body, outsider.access_token)).status, 404)
    }
    assert.equal((await call(poolPath, 'PATCH', { default_pool_size: 1000 })).status, 400)
    assert.equal(
      (
        await call(netPath, 'POST', {
          dbAllowedCidrs: ['0.0.0.0/0\nhost all all all trust'],
          dbAllowedCidrsV6: [],
        })
      ).status,
      400
    )
    assert.equal((await call(pgPath, 'PUT', { shared_preload_libraries: 'untrusted' })).status, 400)
    await sql`update openstead.project_connections set applied=false,credential_revision=null where project_ref=${ref}`
    assert.equal((await ok(poolPath)).default_pool_size, 3)
    assert.equal((await connect(pool.db_port, newPassword, true))[0].role, 'postgres')
    const restart = await request('/projects/' + ref + '/restart', owner.access_token, 'POST', {})
    assert.equal(restart.status, 202, await restart.clone().text())
    let restarted = false
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = await (await request('/projects/' + ref, owner.access_token)).json()
      if (current.status === 'ACTIVE_HEALTHY') {
        restarted = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    assert.ok(restarted)
    const afterRestart = await ok(poolPath)
    assert.equal(afterRestart.db_port, pool.db_port)
    assert.equal(afterRestart.default_pool_size, 3)
    assert.equal((await connect(pool.db_port, newPassword, true))[0].role, 'postgres')
    await assert.rejects(connect(pool.db_port, newPassword, false))
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await call(sslPath)).status, 403)
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F030 upgrades a real database and recovers an interrupted upgrade', async () => {
  const postgres = (await import('postgres')).default
  const { openRuntimeSecrets, removeProjectRuntime } = await import('../src/project-runtime.ts')
  const owner = await createAccount('f030-owner'),
    reader = await createAccount('f030-reader'),
    outsider = await createAccount('f030-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-upgrades',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  const response = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F030 Upgrade',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F030-Database-Test-42!',
    db_sql:
      "create extension citext; create table public.f030_probe(id int primary key,value citext);insert into public.f030_probe values(1,'preserved'); create role f030_app login password 'F030-App-Test-42!'; grant connect on database postgres to f030_app; grant usage on schema public to f030_app; grant select on public.f030_probe to f030_app;",
  })
  assert.equal(response.status, 201, await response.clone().text())
  const { ref } = await response.json()
  const path = '/v1/projects/' + ref + '/upgrade'
  async function call(suffix: string, method = 'GET', body?: object, token = owner.access_token) {
    return fetch('http://localhost:8083' + path + suffix, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
  }
  try {
    for (let i = 0; i < 120; i++) {
      const [p] = await sql`select status from openstead.projects where ref=${ref}`
      if (p.status === 'ACTIVE_HEALTHY') break
      assert.notEqual(p.status, 'INIT_FAILED')
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.equal((await call('/eligibility')).status, 200)
    assert.equal((await (await call('/eligibility')).json()).eligible, true)
    assert.equal(
      (await call('', 'POST', { target_version: '18' }, reader.access_token)).status,
      403
    )
    assert.equal((await call('/eligibility', 'GET', undefined, outsider.access_token)).status, 404)
    assert.equal((await call('', 'POST', { target_version: '99' })).status, 400)
    const ssl = await fetch('http://localhost:8083/v1/projects/' + ref + '/ssl-enforcement', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + owner.access_token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ requestedConfig: { database: true } }),
    })
    assert.equal(ssl.status, 200)
    // A persisted interrupted job must restore the original runtime rather than retry a half-finished migration.
    const [interrupted] =
      await sql`insert into openstead.project_upgrade_jobs(project_ref,target_version,progress) values(${ref},'18','4_attached_volume_to_original_instance') returning id`
    await sql`update openstead.projects set status='UPGRADING' where ref=${ref}`
    for (let i = 0; i < 100; i++) {
      const [j] =
        await sql`select status from openstead.project_upgrade_jobs where id=${interrupted.id}`
      if (j.status === 'failed') break
      await new Promise((r) => setTimeout(r, 300))
    }
    const [recovered] = await sql`select status from openstead.projects where ref=${ref}`
    assert.equal(recovered.status, 'ACTIVE_HEALTHY')
    const [source] = await sql`select * from openstead.projects where ref=${ref}`
    const sourceDb = postgres({
      host: '127.0.0.1',
      port: source.db_port,
      username: 'postgres',
      password: openRuntimeSecrets(source.runtime_secrets).password,
      database: 'postgres',
      max: 1,
      connect_timeout: 3,
    })
    try {
      await sourceDb.unsafe(
        `create function public.f030_compatibility_check(value text) returns boolean language plpgsql immutable as $$ begin if current_setting('server_version_num')::int>=180000 then raise exception 'Simulated incompatible user constraint'; end if; return true; end $$; alter table public.f030_probe add constraint compatibility_check check (public.f030_compatibility_check(value::text));`
      )
    } finally {
      await sourceDb.end()
    }
    const failing = await call('', 'POST', { target_version: '18' })
    assert.equal(failing.status, 202)
    const failingId = (await failing.json()).tracking_id
    let failed: any
    for (let i = 0; i < 180; i++) {
      failed = await (await call('/status?tracking_id=' + failingId)).json()
      if (failed.databaseUpgradeStatus?.status !== 0) break
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.equal(failed.databaseUpgradeStatus.status, 2, 'An incompatible restore must fail safely')
    const [restored] = await sql`select * from openstead.projects where ref=${ref}`
    assert.equal(restored.status, 'ACTIVE_HEALTHY')
    assert.equal(restored.postgres_version, '17')
    const restoredDb = postgres({
      host: '127.0.0.1',
      port: restored.db_port,
      username: 'postgres',
      password: openRuntimeSecrets(restored.runtime_secrets).password,
      database: 'postgres',
      max: 1,
      connect_timeout: 3,
    })
    try {
      const [probe] = await restoredDb`select value from public.f030_probe`
      assert.equal(probe.value, 'preserved')
      await restoredDb.unsafe(
        'alter table public.f030_probe drop constraint compatibility_check; drop function public.f030_compatibility_check(text);'
      )
    } finally {
      await restoredDb.end()
    }
    const started = await call('', 'POST', { target_version: '18', release_channel: 'ga' })
    assert.equal(started.status, 202, await started.clone().text())
    const { tracking_id } = await started.json()
    let done: any
    for (let i = 0; i < 240; i++) {
      done = await (await call('/status?tracking_id=' + tracking_id)).json()
      if (done.databaseUpgradeStatus?.status !== 0) break
      await new Promise((r) => setTimeout(r, 500))
    }
    if (done.databaseUpgradeStatus?.status !== 1) {
      const logs =
        await sql`select event_message from openstead.project_upgrade_logs where project_ref=${ref}`
      assert.fail(JSON.stringify({ done, logs }))
    }
    assert.equal((await (await call('/eligibility')).json()).eligible, false)
    const [p] = await sql`select * from openstead.projects where ref=${ref}`
    assert.equal(p.postgres_version, '18')
    const db = postgres({
      host: '127.0.0.1',
      port: p.db_port,
      username: 'postgres',
      password: openRuntimeSecrets(p.runtime_secrets).password,
      database: 'postgres',
      max: 1,
      connect_timeout: 3,
    })
    try {
      const [probe] =
        await db`select value,current_setting('server_version_num')::int as version from public.f030_probe where id=1`
      assert.equal(probe.value, 'preserved')
      assert.ok(probe.version >= 180000)
      assert.ok(probe.version < 190000)
    } finally {
      await db.end()
    }
    const [connections] =
      await sql`select * from openstead.project_connections where project_ref=${ref}`
    assert.equal(connections.config.ssl, true)
    const appDb = postgres({
      host: '127.0.0.1',
      port: connections.session_port,
      username: 'f030_app',
      password: 'F030-App-Test-42!',
      database: 'postgres',
      ssl: { ca: connections.certificate, rejectUnauthorized: true },
      max: 1,
      connect_timeout: 3,
    })
    try {
      const [row] = await appDb`select value from public.f030_probe`
      assert.equal(row.value, 'preserved')
    } finally {
      await appDb.end()
    }
    // An interruption after cutover must preserve writes already accepted by the new lineage.
    const newDb = postgres({
      host: '127.0.0.1',
      port: p.db_port,
      username: 'postgres',
      password: openRuntimeSecrets(p.runtime_secrets).password,
      database: 'postgres',
      max: 1,
      connect_timeout: 3,
    })
    try {
      await newDb`insert into public.f030_probe values(2,'post-cutover write')`
    } finally {
      await newDb.end()
    }
    const [committed] =
      await sql`insert into openstead.project_upgrade_jobs(project_ref,target_version,progress) values(${ref},'18','9_completed_upgrade') returning id`
    await sql`update openstead.projects set status='UPGRADING' where ref=${ref}`
    for (let i = 0; i < 120; i++) {
      const [job] =
        await sql`select status from openstead.project_upgrade_jobs where id=${committed.id}`
      if (job.status !== 'pending') {
        assert.equal(job.status, 'succeeded')
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    const [online] =
      await sql`select status,postgres_version,db_port from openstead.projects where ref=${ref}`
    assert.equal(online.status, 'ACTIVE_HEALTHY')
    assert.equal(online.postgres_version, '18')
    const onlineDb = postgres({
      host: '127.0.0.1',
      port: online.db_port,
      username: 'postgres',
      password: openRuntimeSecrets(p.runtime_secrets).password,
      database: 'postgres',
      max: 1,
      connect_timeout: 3,
    })
    try {
      const [row] = await onlineDb`select value from public.f030_probe where id=2`
      assert.equal(row.value, 'post-cutover write')
    } finally {
      await onlineDb.end()
    }
    const logQuery = new URLSearchParams({
      sql: 'select id, pg_upgrade_logs.timestamp, event_message from pg_upgrade_logs order by timestamp desc limit 100',
      iso_timestamp_start: '2026-01-01T00:00:00Z',
      iso_timestamp_end: '2030-01-01T00:00:00Z',
    })
    const logs = await request(
      '/projects/' + ref + '/analytics/endpoints/logs.all?' + logQuery,
      owner.access_token
    )
    assert.equal(logs.status, 200, await logs.clone().text())
    assert.ok((await logs.json()).result.length >= 8)
    assert.equal((await call('', 'POST', { target_version: '18' })).status, 409)
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F031 CLI migrations preserve atomic history, detect drift and enforce scoped access', async () => {
  const { mkdtemp, readdir, writeFile, readFile, rename, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os'),
    { join, resolve } = await import('node:path'),
    { promisify } = await import('node:util'),
    { execFile } = await import('node:child_process')
  const exec = promisify(execFile),
    postgres = (await import('postgres')).default
  const { removeProjectRuntime, openRuntimeSecrets } = await import('../src/project-runtime.ts')
  const owner = await createAccount('f031-owner'),
    reader = await createAccount('f031-reader'),
    outsider = await createAccount('f031-outsider')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-migrations',
      tier: 'tier_free',
    })
  ).json()
  const otherOrg = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-other-migrations',
      tier: 'tier_free',
    })
  ).json()
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
  const response = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F031 Migrations',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F031-Database-Test-42!',
  })
  assert.equal(response.status, 201, await response.clone().text())
  const { ref } = await response.json()
  const dir = await mkdtemp(join(tmpdir(), 'openstead-f031-')),
    cli = resolve('../../packages/openstead-cli/dist/cli.js'),
    folder = join(dir, 'openstead', 'migrations'),
    root = 'http://localhost:8083/v1/projects/' + ref + '/database/migrations'
  let token = ''
  async function run(args: string[], code = 0) {
    try {
      const r = await exec(process.execPath, [cli, ...args], {
        cwd: dir,
        env: {
          ...process.env,
          OPENSTEAD_ACCESS_TOKEN: token,
          OPENSTEAD_API_URL: 'http://localhost:8083',
        },
        timeout: 40000,
      })
      assert.equal(code, 0, r.stdout + r.stderr)
      return r.stdout
    } catch (e) {
      const error = e as { code?: number; stdout?: string; stderr?: string }
      assert.equal(error.code, code, error.stderr ?? 'CLI command failed')
      return error.stderr ?? ''
    }
  }
  async function get(url = root, t = owner.access_token) {
    return fetch(url, { headers: { Authorization: 'Bearer ' + t } })
  }
  async function apply(version: string, query: string, t = token) {
    return fetch(root, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + t,
        'Content-Type': 'application/json',
        'X-Openstead-Migration-Version': version,
      },
      body: JSON.stringify({ query, name: 'api_migration' }),
    })
  }
  async function scoped(name: string, permissions: string[], slug = org.slug) {
    const r = await request('/profile/scoped-access-tokens', owner.access_token, 'POST', {
      name,
      permissions,
      organization_slugs: [slug],
    })
    assert.equal(r.status, 201, await r.clone().text())
    return r.json()
  }
  try {
    for (let i = 0; i < 120; i++) {
      const [p] = await sql`select status from openstead.projects where ref=${ref}`
      if (p.status === 'ACTIVE_HEALTHY') break
      assert.notEqual(p.status, 'INIT_FAILED')
      await new Promise((r) => setTimeout(r, 500))
    }
    const scopedToken = await scoped('F031 CLI', [
      'database_migrations_read',
      'database_migrations_write',
    ])
    token = scopedToken.token
    assert.deepEqual(await (await get()).json(), [])
    await run(['init'])
    await run(['link', '--project-ref', ref])
    await run(['migration', 'new', 'first'])
    const first = (await readdir(folder)).find((f) => f.endsWith('_first.sql'))!
    const firstVersion = first.slice(0, 14),
      firstSql =
        "create table public.f031_probe(id int primary key,value text); insert into public.f031_probe values(1,'first');"
    await writeFile(join(folder, first), firstSql)
    assert.match(await run(['db', 'push', '--dry-run']), /Would apply/)
    assert.deepEqual(await (await get()).json(), [])
    assert.match(await run(['db', 'push']), /Migrations applied/)
    assert.match(await run(['db', 'push']), /up to date/)
    assert.match(await run(['migration', 'list']), /yes\tyes\tfirst/)
    const detail = await (await get(root + '/' + firstVersion)).json()
    assert.deepEqual(detail.statements, [firstSql])
    assert.equal((await apply(firstVersion, firstSql)).status, 200)
    assert.equal((await apply(firstVersion, 'select 123')).status, 409)
    await run(['migration', 'new', 'second'])
    const second = (await readdir(folder)).find((f) => f.endsWith('_second.sql'))!
    const secondVersion = second.slice(0, 14)
    await writeFile(
      join(folder, second),
      'create table public.f031_rollback(id int); select * from missing_f031_table;'
    )
    assert.match(await run(['db', 'push'], 1), /Migration failed/)
    assert.equal((await (await get()).json()).length, 1)
    const [p] = await sql`select * from openstead.projects where ref=${ref}`
    const db = postgres({
      host: '127.0.0.1',
      port: p.db_port,
      database: 'postgres',
      username: 'postgres',
      password: openRuntimeSecrets(p.runtime_secrets).password,
      max: 1,
      connect_timeout: 3,
    })
    try {
      const [rolled] = await db`select to_regclass('public.f031_rollback') as relation`
      assert.equal(rolled.relation, null)
      await writeFile(
        join(folder, second),
        "begin; insert into public.f031_probe values(2,'second'); commit;"
      )
      assert.match(await run(['db', 'push']), /Migrations applied/)
      assert.equal((await (await get()).json())[0].version, secondVersion)
      const rows = await db`select * from public.f031_probe order by id`
      assert.equal(rows.length, 2)
      await writeFile(join(folder, first), firstSql + ' -- changed')
      assert.match(await run(['db', 'push'], 1), /was changed/)
      await writeFile(join(folder, first), firstSql)
      await rename(join(folder, first), join(dir, 'held.sql'))
      assert.match(await run(['db', 'push'], 1), /missing locally/)
      await rename(join(dir, 'held.sql'), join(folder, first))
      const configFile = join(dir, 'openstead', 'config.json'),
        config = await readFile(configFile, 'utf8')
      await writeFile(
        configFile,
        JSON.stringify({ projectRef: ref, apiUrl: 'https://untrusted.example' })
      )
      assert.match(await run(['migration', 'list'], 1), /OPENSTEAD_API_URL/)
      await writeFile(configFile, config)
      await db`alter table supabase_migrations.schema_migrations rename to f031_history_saved`
      await db`create table supabase_migrations.schema_migrations(version text primary key)`
      await db`insert into supabase_migrations.schema_migrations values('7')`
      assert.deepEqual(await (await get()).json(), [{ version: '7' }])
      assert.deepEqual(await (await get(root + '/7')).json(), { version: '7' })
      await db`drop table supabase_migrations.schema_migrations`
      await db`alter table supabase_migrations.f031_history_saved rename to schema_migrations`
    } finally {
      await db.end()
    }
    const readToken = await scoped('F031 read', ['database_migrations_read']),
      otherToken = await scoped('F031 other', ['database_migrations_read'], otherOrg.slug)
    assert.equal((await get(root, readToken.token)).status, 200)
    assert.equal((await apply('99990101000000', 'select 1', readToken.token)).status, 403)
    assert.equal((await get(root, otherToken.token)).status, 404)
    assert.equal((await apply('99990101000000', 'select 1', reader.access_token)).status, 403)
    assert.equal((await get(root, outsider.access_token)).status, 404)
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await get()).status, 403)
    await sql`update openstead.organizations set mfa_enforced=false where id=${org.id}`
    assert.equal(
      (await apply('99990101000000', 'set session authorization openstead_admin')).status,
      400
    )
    await request('/profile/scoped-access-tokens/' + scopedToken.id, owner.access_token, 'DELETE')
    assert.equal((await get(root, token)).status, 401)
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
    await rm(dir, { recursive: true, force: true })
  }
})

test('F032 backups restore data, reject corrupt archives and scope single-use downloads', async () => {
  const { readFile, writeFile } = await import('node:fs/promises'),
    { backupPath } = await import('../src/project-backup-storage.ts'),
    { projectAdmin } = await import('../src/project-connection-runtime.ts'),
    { removeProjectRuntime } = await import('../src/project-runtime.ts')
  const owner = await createAccount('f032-owner'),
    reader = await createAccount('f032-reader')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-backup',
      tier: 'tier_free',
    })
  ).json()
  const response = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F032 Backup Checks',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F032-Database-Test-42!',
  })
  assert.equal(response.status, 201, await response.clone().text())
  const { ref } = await response.json()
  const root = 'http://localhost:8083/platform/database/' + ref + '/backups',
    headers = { Authorization: 'Bearer ' + owner.access_token, 'Content-Type': 'application/json' }
  async function state() {
    return (
      await sql<
        import('../src/project-runtime.ts').RuntimeProject[]
      >`select * from openstead.projects where ref=${ref}`
    )[0]
  }
  async function wait(check: () => Promise<boolean>) {
    for (let i = 0; i < 160; i++) {
      if (await check()) return
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.fail('Backup deadline')
  }
  async function post(path: string, body: object = {}) {
    return fetch(root + path, { method: 'POST', headers, body: JSON.stringify(body) })
  }
  async function restore(id: number, expected = 'succeeded') {
    const r = await post('/restore', { id })
    assert.equal(r.status, 202, await r.clone().text())
    const j = await r.json()
    await wait(async () => {
      const [v] =
        await sql`select status from openstead.project_backup_restores where id=${j.tracking_id}`
      if (expected === 'succeeded') assert.notEqual(v.status, 'failed')
      return v.status === expected
    })
  }
  try {
    await wait(async () => (await state()).status === 'ACTIVE_HEALTHY')
    let db = projectAdmin(await state())
    await db`create table public.f032_data(id int primary key,note text)`
    await db`insert into public.f032_data values(1,'before')`
    await db.end()
    const r = await post('')
    assert.equal(r.status, 202)
    const { id } = await r.json()
    await wait(async () => {
      const [b] = await sql`select status from openstead.project_backups where id=${id}`
      assert.notEqual(b.status, 'FAILED')
      return b.status === 'COMPLETED'
    })
    assert.equal(
      (await fetch(root, { headers: { Authorization: 'Bearer ' + reader.access_token } })).status,
      404
    )
    await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
    assert.equal(
      (
        await fetch(root + '/download', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + reader.access_token,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ id }),
        })
      ).status,
      403
    )
    const scoped = await request('/profile/scoped-access-tokens', owner.access_token, 'POST', {
      name: 'F032 read only',
      permissions: ['backups_read'],
      organization_slugs: [org.slug],
    })
    assert.equal(scoped.status, 201)
    const scopedToken = await scoped.json()
    const scopedHeaders = {
      Authorization: 'Bearer ' + scopedToken.token,
      'Content-Type': 'application/json',
    }
    assert.equal((await fetch(root, { headers: scopedHeaders })).status, 200)
    assert.equal(
      (await fetch(root, { method: 'POST', headers: scopedHeaders, body: '{}' })).status,
      403
    )
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await fetch(root, { headers })).status, 403)
    await sql`update openstead.organizations set mfa_enforced=false where id=${org.id}`
    const ticket = await (await post('/download', { id })).json()
    const downloaded = await fetch(ticket.fileUrl)
    assert.equal(downloaded.status, 200)
    assert.equal(
      Buffer.from(await downloaded.arrayBuffer())
        .subarray(0, 5)
        .toString(),
      'PGDMP'
    )
    assert.equal((await fetch(ticket.fileUrl)).status, 404)
    db = projectAdmin(await state())
    await db`insert into public.f032_data values(2,'after')`
    await db.end()
    await restore(id)
    db = projectAdmin(await state())
    assert.deepEqual([...(await db`select * from public.f032_data`)], [{ id: 1, note: 'before' }])
    await db.end()
    const [b] = await sql`select storage_key from openstead.project_backups where id=${id}`
    const file = backupPath(b.storage_key),
      original = await readFile(file)
    await writeFile(file, 'corrupted')
    try {
      await restore(id, 'failed')
      assert.equal((await state()).status, 'RESTORE_FAILED')
      db = projectAdmin(await state())
      assert.equal((await db`select count(*)::int as count from public.f032_data`)[0].count, 1)
      await db.end()
    } finally {
      await writeFile(file, original)
    }
    await restore(id)
    assert.equal((await state()).status, 'ACTIVE_HEALTHY')
    await sql`update openstead.project_backups set created_at=now()-interval '8 days' where id=${id}`
    await wait(
      async () =>
        (await sql`select status from openstead.project_backups where id=${id}`)[0].status ===
        'REMOVED'
    )
    assert.equal((await post('/download', { id })).status, 404)
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F033 WAL recovery preserves committed history, rotates retention and rejects corrupt archives', async () => {
  const { readFile, writeFile, readdir, access } = await import('node:fs/promises'),
    { join } = await import('node:path'),
    { pitrPath } = await import('../src/project-pitr-storage.ts'),
    { projectAdmin } = await import('../src/project-connection-runtime.ts'),
    { removeProjectRuntime } = await import('../src/project-runtime.ts')
  const owner = await createAccount('f033-owner'),
    reader = await createAccount('f033-reader')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-pitr',
      tier: 'tier_free',
    })
  ).json()
  const response = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F033 WAL Checks',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F033-Database-Test-42!',
  })
  assert.equal(response.status, 201, await response.clone().text())
  const { ref } = await response.json()
  await useProFixture(org.id)
  const root = 'http://localhost:8083/platform/database/' + ref + '/backups/pitr'
  const headers = {
    Authorization: 'Bearer ' + owner.access_token,
    'Content-Type': 'application/json',
  }
  const post = (path: string, body: object, token = owner.access_token) =>
    fetch(root + path, {
      method: 'POST',
      headers: {
        ...headers,
        Authorization: 'Bearer ' + token,
        ...('retention_days' in body && {
          'X-Openstead-Monthly-Cents':
            body.retention_days === 28 ? '4500' : body.retention_days === 14 ? '2500' : '1500',
        }),
      },
      body: JSON.stringify(body),
    })
  async function state() {
    return (
      await sql<
        import('../src/project-runtime.ts').RuntimeProject[]
      >`select * from openstead.projects where ref=${ref}`
    )[0]
  }
  async function wait(check: () => Promise<boolean>) {
    for (let i = 0; i < 240; i++) {
      if (await check()) return
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.fail('PITR operation deadline')
  }
  async function ready() {
    await wait(async () => {
      const [c] = await sql`select state,error from openstead.project_pitr where project_ref=${ref}`
      assert.notEqual(c?.state, 'failed', c?.error)
      return (
        c?.state === 'ready' &&
        (await state()).status === 'ACTIVE_HEALTHY' &&
        Boolean(
          (
            await sql`select archived_at from openstead.project_pitr_epochs where id=(select epoch from openstead.project_pitr where project_ref=${ref})`
          )[0]?.archived_at
        )
      )
    })
  }
  async function restore(target: number, expected = 'succeeded') {
    const r = await post('', { recovery_time_target_unix: target })
    assert.equal(r.status, 202, await r.clone().text())
    const job = await r.json()
    await wait(async () => {
      const [j] =
        await sql`select status,error from openstead.project_backup_restores where id=${job.tracking_id}`
      if (expected === 'succeeded') assert.notEqual(j.status, 'failed', j.error)
      return j.status === expected
    })
    return job.tracking_id
  }
  try {
    await wait(async () => (await state()).status === 'ACTIVE_HEALTHY')
    assert.equal(
      (
        await fetch(root + '/status', {
          headers: { Authorization: 'Bearer ' + reader.access_token },
        })
      ).status,
      404
    )
    await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
    assert.equal((await post('/config', { enabled: true }, reader.access_token)).status, 403)
    const scoped = await (
      await request('/profile/scoped-access-tokens', owner.access_token, 'POST', {
        name: 'F033 read only',
        permissions: ['backups_read'],
        organization_slugs: [org.slug],
      })
    ).json()
    assert.equal(
      (await fetch(root + '/status', { headers: { Authorization: 'Bearer ' + scoped.token } }))
        .status,
      200
    )
    assert.equal((await post('/config', { enabled: true }, scoped.token)).status, 403)
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await post('/config', { enabled: true })).status, 403)
    await sql`update openstead.organizations set mfa_enforced=false where id=${org.id}`
    assert.equal((await post('/config', { enabled: true, retention_days: 5 })).status, 400)
    assert.equal((await post('/config', { enabled: true, retention_days: 7 })).status, 202)
    await ready()
    const addons = await (
      await request('/projects/' + ref + '/billing/addons', owner.access_token)
    ).json()
    assert.equal(
      addons.selected_addons.find((a: { type: string }) => a.type === 'pitr').variant.meta
        .backup_duration_days,
      7
    )
    const perms = await (await request('/profile/permissions/v2', owner.access_token)).json()
    assert.ok(
      perms.organizations
        .find((o: { slug: string }) => o.slug === org.slug)
        .projects.find((p: { ref: string }) => p.ref === ref)
        .permissions.includes('infra_add_ons_write')
    )
    assert.equal(
      (await post('', { recovery_time_target_unix: Math.floor(Date.now() / 1000) + 86400 })).status,
      409
    )
    // Age only the disposable base to exercise daily rotation without waiting a day.
    const [old] = await sql`select epoch from openstead.project_pitr where project_ref=${ref}`
    await sql`update openstead.project_pitr_epochs set started_at=now()-interval '25 hours',archived_at=null where id=${old.epoch}`
    await wait(
      async () =>
        (await sql`select epoch from openstead.project_pitr where project_ref=${ref}`)[0].epoch !==
        old.epoch
    )
    await wait(async () =>
      Boolean(
        (
          await sql`select archived_at from openstead.project_pitr_epochs where id=(select epoch from openstead.project_pitr where project_ref=${ref})`
        )[0]?.archived_at
      )
    )
    let db = projectAdmin(await state())
    await db`create table public.f033_data(id int primary key,note text)`
    await db`insert into public.f033_data values(1,'before')`
    await new Promise((r) => setTimeout(r, 1200))
    const [clock] = await db`select clock_timestamp() as time`
    const target = Math.floor(clock.time.getTime() / 1000)
    await new Promise((r) => setTimeout(r, 1200))
    await db`insert into public.f033_data values(2,'after')`
    await db.end()
    await sql`update openstead.project_pitr_epochs set archived_at=null where id=(select epoch from openstead.project_pitr where project_ref=${ref})`
    await wait(async () => {
      const [e] =
        await sql`select archived_at from openstead.project_pitr_epochs where id=(select epoch from openstead.project_pitr where project_ref=${ref})`
      return e.archived_at?.getTime() > target * 1000 + 1000
    })
    const [epoch] = await sql`select epoch from openstead.project_pitr where project_ref=${ref}`
    const path = pitrPath(ref, epoch.epoch),
      files = await readdir(join(path, 'wal'))
    const wal = join(
      path,
      'wal',
      files.find((f) => /^[0-9A-F]{24}\.gz$/.test(f))!
    )
    const original = await readFile(wal)
    await writeFile(wal, 'corrupt')
    try {
      await restore(target, 'failed')
      assert.equal((await state()).status, 'ACTIVE_HEALTHY')
      db = projectAdmin(await state())
      assert.equal((await db`select count(*)::int as n from public.f033_data`)[0].n, 2)
      await db.end()
    } finally {
      await writeFile(wal, original)
    }
    const job = await restore(target)
    db = projectAdmin(await state())
    assert.deepEqual(
      [...(await db`select * from public.f033_data order by id`)],
      [{ id: 1, note: 'before' }]
    )
    assert.equal(
      (await db`select current_setting('data_directory') as path`)[0].path,
      '/var/lib/postgresql/data/pitr-' + job
    )
    await db.end()
    await ready()
    for (const days of [14, 28]) {
      assert.equal((await post('/config', { enabled: true, retention_days: days })).status, 202)
      assert.equal((await (await fetch(root + '/status', { headers })).json()).retention_days, days)
    }
    await sql`update openstead.project_pitr_epochs set ended_at=now()-interval '29 days' where id=${old.epoch}`
    await wait(
      async () =>
        !(await sql`select 1 from openstead.project_pitr_epochs where id=${old.epoch}`).length
    )
    await assert.rejects(access(pitrPath(ref, old.epoch)))
    assert.equal((await post('/config', { enabled: false, retention_days: 28 })).status, 202)
    await wait(
      async () =>
        (await sql`select state from openstead.project_pitr where project_ref=${ref}`)[0].state ===
        'disabled'
    )
    assert.equal((await post('', { recovery_time_target_unix: target })).status, 409)
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F034 generated REST API honors RLS, schema profiles, SDK requests and public gateway metadata', async () => {
  const { projectAdmin } = await import('../src/project-connection-runtime.ts'),
    { openRuntimeSecrets, removeProjectRuntime } = await import('../src/project-runtime.ts'),
    { runtimeApiKey } = await import('../src/project-gateway.ts'),
    { SignJWT } = await import('jose')
  const owner = await createAccount('f034-owner'),
    reader = await createAccount('f034-reader')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-rest',
      tier: 'tier_free',
    })
  ).json()
  const created = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F034 REST Checks',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F034-Database-Test-42!',
  })
  assert.equal(created.status, 201, await created.clone().text())
  const { ref } = await created.json(),
    base = 'http://localhost:8083/project/' + ref + '/rest/v1'
  const state = async () =>
    (
      await sql<
        import('../src/project-runtime.ts').RuntimeProject[]
      >`select * from openstead.projects where ref=${ref}`
    )[0]
  async function wait(check: () => Promise<boolean>) {
    for (let i = 0; i < 160; i++) {
      if (await check()) return
      await new Promise((r) => setTimeout(r, 250))
    }
    assert.fail('REST initialization deadline')
  }
  try {
    await wait(async () => (await state()).status === 'ACTIVE_HEALTHY')
    const p = await state(),
      secret = openRuntimeSecrets(p.runtime_secrets!)
    const anon = await runtimeApiKey(ref, 'anon', secret.jwtSecret),
      service = await runtimeApiKey(ref, 'service_role', secret.jwtSecret)
    const userId = randomUUID(),
      otherId = randomUUID()
    const user = await new SignJWT({ role: 'authenticated' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(secret.jwtSecret))
    const db = projectAdmin(p)
    try {
      await db`create table public.f034_categories(id int primary key,name text)`
      await db`create table public.f034_records(id int primary key,category_id int references public.f034_categories,owner_id uuid,name text,visible boolean default false)`
      await db`insert into public.f034_categories values(1,'Category')`
      await db`insert into public.f034_records values(1,1,${userId},'Public',true),(2,1,${otherId},'Other private',false),(3,1,${userId},'Own private',false)`
      await db`alter table public.f034_records enable row level security`
      await db`create policy public_read on public.f034_records for select to anon using(visible)`
      await db`create policy own_records on public.f034_records to authenticated using(owner_id=(current_setting('request.jwt.claims',true)::jsonb->>'sub')::uuid) with check(owner_id=(current_setting('request.jwt.claims',true)::jsonb->>'sub')::uuid)`
      await db`create function public.f034_echo(value text) returns text language sql immutable as 'select value'`
      await db`create schema api`
      await db`grant usage on schema api to anon,authenticated,service_role`
      await db`create table api.f034_profile(id int primary key)`
      await db`insert into api.f034_profile values(34)`
      await db`grant select on api.f034_profile to anon,authenticated,service_role`
      await db`grant select,insert,update,delete on public.f034_records,public.f034_categories to anon,authenticated,service_role`
      await db`grant execute on function public.f034_echo(text) to anon,authenticated,service_role`
      await db`notify pgrst,'reload schema'`
    } finally {
      await db.end()
    }
    const data = (
      path: string,
      method = 'GET',
      body?: object,
      key = anon,
      extra: Record<string, string> = {}
    ) =>
      fetch(base + path, {
        method,
        headers: { apikey: key, 'Content-Type': 'application/json', ...extra },
        body: body ? JSON.stringify(body) : undefined,
      })
    await wait(async () => (await data('/f034_records')).status === 200)
    assert.equal((await fetch(base + '/f034_records')).status, 401)
    assert.equal((await data('/f034_records', 'GET', undefined, 'invalid')).status, 401)
    const foreign = await runtimeApiKey('00000000000000000000', 'anon', secret.jwtSecret)
    assert.equal((await data('/f034_records', 'GET', undefined, foreign)).status, 401)
    assert.deepEqual(
      (await (await data('/f034_records?select=id&order=id')).json()).map(
        (r: { id: number }) => r.id
      ),
      [1]
    )
    assert.deepEqual(
      (
        await (
          await data('/f034_records?select=id&order=id', 'GET', undefined, anon, {
            Authorization: 'Bearer ' + user,
          })
        ).json()
      ).map((r: { id: number }) => r.id),
      [1, 3]
    )
    assert.equal((await data('/f034_records', 'POST', { id: 10, name: 'denied' })).status, 401)
    const insert = await data(
      '/f034_records',
      'POST',
      { id: 10, name: 'created', owner_id: userId },
      anon,
      { Authorization: 'Bearer ' + user, Prefer: 'return=representation' }
    )
    assert.equal(insert.status, 201, await insert.clone().text())
    assert.equal(
      (
        await data('/f034_records', 'POST', { id: 11, owner_id: otherId }, anon, {
          Authorization: 'Bearer ' + user,
        })
      ).status,
      403
    )
    assert.equal(
      (await data('/f034_records?id=eq.10', 'PATCH', { name: 'updated' }, service)).status,
      204
    )
    assert.equal(
      (await data('/f034_records?id=eq.10', 'PUT', { id: 10, name: 'replaced' }, service)).status,
      204
    )
    const selected = await data(
      '/f034_records?select=id,f034_categories(name)&id=eq.1',
      'GET',
      undefined,
      service
    )
    assert.equal((await selected.json())[0].f034_categories.name, 'Category')
    const ranged = await data('/f034_records?order=id', 'GET', undefined, service, {
      Range: '0-0',
      Prefer: 'count=exact',
    })
    assert.match(ranged.headers.get('content-range') ?? '', /^0-0\/4$/)
    assert.equal((await ranged.json()).length, 1)
    const head = await data('/f034_records', 'HEAD', undefined, service, { Prefer: 'count=exact' })
    assert.equal(await head.text(), '')
    assert.match(head.headers.get('content-range') ?? '', /\/4$/)
    assert.equal(
      await (await data('/rpc/f034_echo', 'POST', { value: 'Openstead RPC' })).json(),
      'Openstead RPC'
    )
    assert.equal(await (await data('/rpc/f034_echo?value=read', 'GET')).json(), 'read')
    assert.equal((await data('/f034_records?id=eq.10', 'DELETE', undefined, service)).status, 204)
    const { createRequire } = await import('node:module')
    const require = createRequire(import.meta.url)
    const { createClient } = require(
      require.resolve('@supabase/supabase-js', {
        paths: [new URL('../../studio/', import.meta.url).pathname],
      })
    )
    const client = createClient(base.replace('/rest/v1', ''), anon, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    const sdk = await client.from('f034_records').select('id').order('id')
    assert.equal(sdk.error, null)
    assert.deepEqual(sdk.data, [{ id: 1 }])
    const root = await (await data('')).json()
    assert.equal(root.host, 'localhost:8083')
    assert.equal(root.basePath, '/project/' + ref + '/rest/v1')
    const docsPath = '/projects/' + ref + '/api/rest'
    const docs = await request(docsPath, owner.access_token)
    assert.equal(docs.status, 200)
    assert.ok((await docs.json()).paths['/f034_records'])
    assert.equal((await request(docsPath, undefined)).status, 401)
    assert.equal((await request(docsPath, reader.access_token)).status, 404)
    await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
    assert.equal((await request(docsPath, reader.access_token)).status, 200)
    assert.equal((await request(docsPath, owner.access_token, 'POST', {})).status, 405)
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await request(docsPath, owner.access_token)).status, 403)
    await sql`update openstead.organizations set mfa_enforced=false where id=${org.id}`
    const options = await fetch(base + '/f034_records', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://client.example',
        'Access-Control-Request-Method': 'PUT',
        'Access-Control-Request-Headers': 'apikey,authorization,x-client-info',
      },
    })
    assert.equal(options.status, 204)
    assert.equal(options.headers.get('access-control-allow-origin'), '*')
    assert.match(options.headers.get('access-control-allow-methods') ?? '', /PUT/)
    const cross = await data('/f034_records', 'GET', undefined, anon, {
      Origin: 'https://client.example',
    })
    assert.equal(cross.headers.get('access-control-allow-origin'), '*')
    assert.match(cross.headers.get('access-control-expose-headers') ?? '', /content-range/)
    const config = {
      db_schema: 'public,api',
      db_extra_search_path: 'public',
      max_rows: 1,
      db_pool: 2,
    }
    const configPath = '/projects/' + ref + '/config/postgrest'
    assert.equal((await request(configPath, reader.access_token, 'PATCH', config)).status, 403)
    const updated = await request(configPath, owner.access_token, 'PATCH', config)
    assert.equal(updated.status, 200, await updated.clone().text())
    assert.equal((await (await data('/f034_records', 'GET', undefined, service)).json()).length, 1)
    assert.equal(
      (
        await (
          await data('/f034_profile', 'GET', undefined, anon, { 'Accept-Profile': 'api' })
        ).json()
      )[0].id,
      34
    )
    assert.equal(
      (await data('/f034_records', 'GET', undefined, anon, { 'Accept-Profile': 'unexposed' }))
        .status,
      406
    )
    const profileDocs = await (await request(docsPath + '?schema=api', owner.access_token)).json()
    assert.ok(profileDocs.paths['/f034_profile'])
    assert.equal(profileDocs.paths['/f034_records'], undefined)
    assert.equal((await request(docsPath + '?schema=auth', owner.access_token)).status, 400)
    assert.equal(
      (await (await request('/projects/' + ref + '/settings', owner.access_token)).json())
        .app_config.db_schema,
      'public,api'
    )
    assert.equal(
      (await request(configPath, owner.access_token, 'PATCH', { ...config, db_schema: '' })).status,
      200
    )
    assert.equal((await data('/f034_records')).status, 503)
    assert.equal((await request(docsPath, owner.access_token)).status, 409)
    assert.equal((await request(configPath, owner.access_token, 'PATCH', config)).status, 200)
    assert.equal((await data('/f034_records')).status, 200)
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('F035 native GraphQL enforces RLS, introspection, schema exposure and dashboard permissions', async () => {
  const { projectAdmin } = await import('../src/project-connection-runtime.ts'),
    { removeProjectRuntime, openRuntimeSecrets } = await import('../src/project-runtime.ts'),
    { runtimeApiKey } = await import('../src/project-gateway.ts')
  const owner = await createAccount('f035-owner'),
    reader = await createAccount('f035-reader')
  const org = await (
    await request('/organizations', owner.access_token, 'POST', {
      name: prefix + '-graphql',
      tier: 'tier_free',
    })
  ).json()
  const created = await request('/projects', owner.access_token, 'POST', {
    organization_slug: org.slug,
    name: 'F035 GraphQL Checks',
    cloud_provider: 'AWS',
    db_region: 'local',
    db_pass: 'F035-Database-Test-42!',
  })
  assert.equal(created.status, 201, await created.clone().text())
  const { ref } = await created.json(),
    path = '/projects/' + ref + '/api/graphql'
  const state = async () =>
    (
      await sql<
        import('../src/project-runtime.ts').RuntimeProject[]
      >`select * from openstead.projects where ref=${ref}`
    )[0]
  try {
    for (let i = 0; i < 120 && (await state()).status !== 'ACTIVE_HEALTHY'; i++)
      await new Promise((r) => setTimeout(r, 250))
    const p = await state()
    assert.equal(p.status, 'ACTIVE_HEALTHY')
    const db = projectAdmin(p)
    try {
      assert.equal(
        (await db`select extversion from pg_extension where extname='pg_graphql'`)[0]?.extversion,
        '1.6.3'
      )
      await db`create table public.f035_notes(id int primary key, body text,visible boolean)`
      await db`insert into public.f035_notes values(1,'public',true),(2,'private',false)`
      await db`grant select,insert,update,delete on public.f035_notes to postgres,anon,authenticated,service_role`
      await db`alter table public.f035_notes enable row level security`
      await db`create policy visible_notes on public.f035_notes for select to anon using(visible)`
      await db`create policy owner_notes on public.f035_notes to postgres using(true) with check(true)`
      await db`comment on schema public is 'GraphQL test @graphql({"introspection":true,"max_rows":20})'`
    } finally {
      await db.end()
    }
    const query = '{ f035_notesCollection { edges { node { id body } } } }'
    const anon = await runtimeApiKey(ref, 'anon', openRuntimeSecrets(p.runtime_secrets!).jwtSecret),
      service = await runtimeApiKey(
        ref,
        'service_role',
        openRuntimeSecrets(p.runtime_secrets!).jwtSecret
      )
    const publicQuery = (q: string, key = anon, extra: Record<string, string> = {}) =>
      fetch('http://localhost:8083/project/' + ref + '/graphql/v1', {
        method: 'POST',
        headers: { apikey: key, 'Content-Type': 'application/json', ...extra },
        body: JSON.stringify({ query: q }),
      })
    const r = await publicQuery(query)
    assert.equal(r.status, 200, await r.clone().text())
    assert.deepEqual(
      (await r.json()).data.f035_notesCollection.edges.map(
        (e: { node: { id: number } }) => e.node.id
      ),
      [1]
    )
    assert.equal(
      (await (await publicQuery(query, service)).json()).data.f035_notesCollection.edges.length,
      2
    )
    assert.ok((await (await publicQuery('{__schema{queryType{name}}}')).json()).data.__schema)
    const admin = await request(path, owner.access_token, 'POST', { query })
    assert.equal(admin.status, 200, await admin.clone().text())
    assert.equal((await admin.json()).data.f035_notesCollection.edges.length, 2)
    assert.equal((await request(path, reader.access_token, 'POST', { query })).status, 404)
    await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${reader.user.id},'readonly')`
    assert.equal((await request(path, reader.access_token, 'POST', { query })).status, 200)
    const mutation =
      'mutation { insertIntof035_notesCollection(objects:[{id:3,body:"new",visible:true}]) { affectedCount } }'
    const denied = await request(path, reader.access_token, 'POST', { query: mutation })
    const deniedBody = await denied.json()
    assert.ok(denied.status === 400 || deniedBody.errors)
    const write = await request(path, owner.access_token, 'POST', { query: mutation })
    assert.equal(write.status, 200)
    assert.equal((await write.json()).data.insertIntof035_notesCollection.affectedCount, 1)
    const introspection = await request(
      '/pg-meta/' +
        ref +
        '/query?name=pg-graphql-schema-comment&key=pg-graphql-schema-comment-public',
      owner.access_token,
      'POST',
      { query: "select obj_description('public'::regnamespace,'pg_namespace') as comment;" }
    )
    assert.equal(introspection.status, 200, await introspection.clone().text())
    const disable = await request(
      '/pg-meta/' + ref + '/query?name=graphql-introspection-set',
      owner.access_token,
      'POST',
      {
        query: `comment on schema public is 'GraphQL test @graphql({"introspection":false,"max_rows":20})';`,
      }
    )
    assert.equal(disable.status, 200, await disable.clone().text())
    assert.ok((await (await publicQuery('{__schema{queryType{name}}}')).json()).errors)
    assert.ok((await (await publicQuery(query)).json()).data)
    const invalid = await publicQuery(query, 'invalid')
    assert.equal(invalid.status, 401)
    const foreign = await runtimeApiKey(
      '00000000000000000000',
      'anon',
      openRuntimeSecrets(p.runtime_secrets!).jwtSecret
    )
    assert.equal((await publicQuery(query, foreign)).status, 401)
    assert.equal(
      (await publicQuery(query, anon, { Origin: 'https://client.example' })).headers.get(
        'access-control-allow-origin'
      ),
      '*'
    )
    const malformed = await request(path, owner.access_token, 'POST', { query: 'not graphql' })
    assert.equal(malformed.status, 200)
    assert.ok((await malformed.json()).errors)
    await sql`update openstead.organizations set mfa_enforced=true where id=${org.id}`
    assert.equal((await request(path, owner.access_token, 'POST', { query })).status, 403)
    await sql`update openstead.organizations set mfa_enforced=false where id=${org.id}`
    const config = { db_schema: '', db_extra_search_path: 'public', max_rows: 1000, db_pool: 10 }
    assert.equal(
      (await request('/projects/' + ref + '/config/postgrest', owner.access_token, 'PATCH', config))
        .status,
      200
    )
    assert.equal((await publicQuery(query)).status, 503)
  } finally {
    await removeProjectRuntime(ref)
    await sql`delete from openstead.projects where ref=${ref}`
  }
})

test('project drain tests report receiver rejection without claiming success', async () => {
  const { createServer } = await import('node:http')
  let rejectDelivery = true
  const receiver = createServer((req, res) => {
    req.resume()
    res.writeHead(rejectDelivery ? 503 : 204).end()
  })
  await new Promise<void>((resolve) => receiver.listen(8094, '127.0.0.1', resolve))
  try {
    const owner = await createAccount('project-drain-owner')
    const org = await (
      await request('/organizations', owner.access_token, 'POST', {
        name: prefix + '-project-drains',
        tier: 'tier_free',
      })
    ).json()
    const ref = randomBytes(10).toString('hex')
    await sql`insert into openstead.projects(ref,organization_id,name) values(${ref},${org.id},'Disposable drain response check')`
    await useProFixture(org.id)
    const path = `/projects/${ref}/analytics/log-drains`
    const destination = {
      name: 'Disposable receiver',
      type: 'webhook',
      config: { url: 'http://127.0.0.1:8094/', http: 'http1', gzip: false },
    }
    assert.equal((await request(path, owner.access_token, 'POST', destination)).status, 409)
    const createdDrain = await request(path, owner.access_token, 'POST', destination, 1000)
    assert.equal(createdDrain.status, 201)
    const drain = await createdDrain.json()
    const failed = await request(`${path}/${drain.token}/test`, owner.access_token, 'POST')
    assert.equal(failed.status, 200)
    assert.deepEqual(await failed.json(), {
      'connected?': false,
      reason:
        'Destination did not accept the test. Check its URL, protocol, authentication and receiver logs.',
    })
    rejectDelivery = false
    const succeeded = await request(`${path}/${drain.token}/test`, owner.access_token, 'POST')
    assert.equal(succeeded.status, 200)
    assert.equal((await succeeded.json())['connected?'], true)
  } finally {
    await new Promise<void>((resolve) => receiver.close(() => resolve()))
  }
})
