import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID, randomBytes, createHash } from 'node:crypto'
import { sql } from '../src/database.ts'
import { marketplaceManifest } from '../src/marketplace-schema.ts'
const f = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(f.ref, 'ed8e9bc6f07a67cc376c')
const root = 'http://localhost:8083',
  oauthBase = '/platform/organizations/' + f.org + '/oauth/apps',
  slug = 'f063-' + randomUUID().slice(0, 8),
  install = '/platform/integrations/partners/' + f.ref + '/' + slug
const session = await (
  await fetch('http://127.0.0.1:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: f.email, password: f.password }),
  })
).json()
assert.ok(session.access_token)
const call = (path: string, method = 'GET', body?: unknown) =>
  fetch(root + path, {
    method,
    headers: {
      authorization: 'Bearer ' + session.access_token,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  })
const statuses = async () => {
  const r = await call('/platform/integrations/partners/' + f.ref)
  assert.equal(r.status, 200, await r.clone().text())
  return (await r.json()).integrations
}
let appId: string | undefined
try {
  assert.equal((await fetch(root + '/platform/marketplace/listings')).status, 401)
  const appResponse = await call(oauthBase, 'POST', {
    name: 'F063 disposable partner',
    website: 'http://localhost:8787',
    redirect_uris: ['http://localhost:8787/callback'],
    scopes: ['projects:read'],
  })
  assert.equal(appResponse.status, 201, await appResponse.clone().text())
  const app = await appResponse.json()
  appId = app.id
  const manifest = marketplaceManifest.parse({
    slug,
    title: 'F063 disposable partner',
    description: 'Local acceptance fixture.',
    content: 'Test OAuth integration; removed after verification.',
    website_url: 'http://localhost:8787',
    documentation_url: 'http://localhost:8787/docs',
    installation_url: 'http://localhost:8787/start',
    built_by: 'Openstead local test',
  })
  await sql`insert into openstead.marketplace_listings(slug,app_id,manifest) values(${slug},${appId!},${sql.json(manifest)})`
  const catalog = async () => {
    const r = await call('/platform/marketplace/listings')
    assert.equal(r.status, 200)
    return r.json()
  }
  assert.ok(
    !(await catalog()).some((l: { slug: string }) => l.slug === slug),
    'drafts are not visible'
  )
  assert.equal((await call(install, 'POST')).status, 404)
  await sql`update openstead.marketplace_listings set published_at=now() where slug=${slug}`
  assert.ok((await catalog()).some((l: { slug: string }) => l.slug === slug))
  const started = await call(install, 'POST')
  assert.equal(started.status, 200)
  const redirect = new URL((await started.json()).redirectUrl)
  assert.equal(redirect.origin, 'http://localhost:8787')
  assert.equal(redirect.searchParams.get('project_ref'), f.ref)
  assert.equal(
    (await statuses()).find((i: { listing_slug: string }) => i.listing_slug === slug).status,
    'installing'
  )
  await sql`update openstead.partner_installations set expires_at=now()-interval '1 second' where project_ref=${f.ref} and listing_slug=${slug}`
  assert.equal(
    (await statuses()).find((i: { listing_slug: string }) => i.listing_slug === slug).status,
    'error',
    'unfinished consent settles as error'
  )
  assert.equal((await call(install, 'POST')).status, 200)
  const verifier = randomBytes(32).toString('base64url'),
    state = randomBytes(24).toString('hex')
  const start = await fetch(
    root +
      '/v1/oauth/authorize?' +
      new URLSearchParams({
        client_id: app.client_id,
        response_type: 'code',
        redirect_uri: 'http://localhost:8787/callback',
        scope: 'projects:read',
        state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      }),
    { redirect: 'manual' }
  )
  assert.equal(start.status, 302)
  const id = new URL(start.headers.get('location')!).searchParams.get('auth_id')!
  assert.equal((await call('/platform/oauth/authorizations/' + id)).status, 200)
  const consent = await call(
    '/platform/organizations/' + f.org + '/oauth/authorizations/' + id,
    'POST',
    {}
  )
  assert.equal(consent.status, 200, await consent.clone().text())
  const callback = new URL((await consent.json()).url)
  assert.equal(callback.searchParams.get('state'), state)
  const tokenResponse = await fetch(root + '/v1/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: app.client_id,
      client_secret: app.client_secret,
      code: callback.searchParams.get('code')!,
      redirect_uri: 'http://localhost:8787/callback',
      code_verifier: verifier,
    }),
  })
  assert.equal(tokenResponse.status, 200, await tokenResponse.clone().text())
  const token = (await tokenResponse.json()).access_token
  assert.equal(
    (await statuses()).find((i: { listing_slug: string }) => i.listing_slug === slug).status,
    'ready'
  )
  const invoke = () =>
    fetch(root + '/platform/projects', { headers: { authorization: 'Bearer ' + token } })
  const permitted = await invoke()
  assert.equal(permitted.status, 200)
  assert.ok(
    !(await permitted.json()).some(
      (project: { ref: string }) => project.ref === 'a866ee048a544292e42d'
    ),
    'partner cannot list projects in other organizations'
  )
  const [grant] =
    await sql`select grant_id from openstead.partner_installations where project_ref=${f.ref} and listing_slug=${slug}`
  const revoke = await call(oauthBase + '/' + grant.grant_id + '/revoke', 'POST')
  assert.ok(revoke.ok, await revoke.text())
  assert.equal((await invoke()).status, 401, 'revoked partner tokens stop working')
  assert.equal(
    (await statuses()).find((i: { listing_slug: string }) => i.listing_slug === slug).status,
    'error'
  )
  console.log(
    'Marketplace passed: draft/public catalog, install redirect, expiry, real OAuth/PKCE consent and exchange, ready state, grant revocation and token denial.'
  )
} finally {
  if (appId) assert.equal((await call(oauthBase + '/' + appId, 'DELETE')).status, 200)
  await sql.end()
}
