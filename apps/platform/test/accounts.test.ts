import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { sql } from '../src/database.ts'

const api = 'http://localhost:8083/platform'
const auth = 'http://localhost:9999'
const password = 'Openstead-Test-42!'
const prefix = 'accounts-' + randomBytes(6).toString('hex')
const created: string[] = []
async function request(path: string, token?: string, method = 'GET', body?: object) {
  return fetch(api + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
}
async function messageFor(email: string, subject?: string) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const list = await (await fetch('http://localhost:8025/api/v1/messages')).json()
    const match = list.messages.find(
      (m: { To: { Address: string }[]; Subject: string }) =>
        m.To.some((t) => t.Address === email) && (!subject || m.Subject.includes(subject))
    )
    if (match) return (await fetch('http://localhost:8025/api/v1/message/' + match.ID)).json()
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
