import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createHmac, randomUUID } from 'node:crypto'
process.env.OPENSTEAD_GITHUB_CLIENT_ID = 'test-openstead-app'
process.env.OPENSTEAD_GITHUB_CLIENT_SECRET = 'test-only-client-secret'
process.env.OPENSTEAD_GITHUB_APP_SLUG = 'test-openstead-app'
process.env.OPENSTEAD_GITHUB_WEBHOOK_SECRET = 'test-only-webhook-secret-'.repeat(3)
const { app } = await import('../src/app.ts'),
  { sql } = await import('../src/database.ts')
const { sealGitHubToken, openGitHubToken, validGitHubSignature } =
  await import('../src/github-client.ts')
const fixture = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(fixture.ref, 'ed8e9bc6f07a67cc376c')
const nativeFetch = globalThis.fetch
const auth = await (
  await nativeFetch('http://127.0.0.1:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: fixture.email, password: fixture.password }),
  })
).json()
const [user] = await sql`select id from auth.users where email=${fixture.email}`
const existing = await sql`select id from openstead.github_authorizations where user_id=${user.id}`
assert.equal(existing.length, 0, 'fixture must not have a real GitHub connection')
let exchanges = 0
const token = 'test-token-' + randomUUID()
globalThis.fetch = async (input, init) => {
  const url = String(input)
  if (url === 'https://github.com/login/oauth/access_token') {
    exchanges++
    return Response.json({ access_token: token })
  }
  if (url === 'https://api.github.com/user')
    return Response.json({ id: 570060, login: 'f060-disposable' })
  if (url.startsWith('https://api.github.com/user/installations?'))
    return Response.json({
      installations: [
        { id: 570060, app_slug: 'test-openstead-app', suspended_at: null },
        { id: 999999, app_slug: 'other-app' },
      ],
    })
  if (url.startsWith('https://api.github.com/user/installations/570060/repositories?'))
    return Response.json({
      repositories: [
        { id: 570061, full_name: 'openstead-test/repository', default_branch: 'main' },
      ],
    })
  if (url.startsWith('https://api.github.com/repos/openstead-test/repository/branches?'))
    return Response.json([{ name: 'main' }, { name: 'feature/example' }])
  if (url.startsWith('https://api.github.com/repos/openstead-test/repository/branches/'))
    return Response.json({ name: decodeURIComponent(url.split('/branches/')[1]) })
  if (url.includes('/contents/openstead/config.toml?'))
    return Response.json({
      type: 'file',
      encoding: 'base64',
      size: 30,
      content: Buffer.from('[api]\nmax_rows=1000\n').toString('base64'),
      sha: 'test-sha',
    })
  throw Error('Unexpected test network destination: ' + new URL(url).origin)
}
async function request(path: string, method = 'GET', body?: unknown) {
  return app.request('http://localhost:8083' + path, {
    method,
    headers: { authorization: 'Bearer ' + auth.access_token, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
const base = '/platform/integrations/github'
let connectionId: number | undefined,
  delivery = randomUUID()
const deliveries = new Set([delivery])
try {
  assert.equal((await app.request('http://localhost:8083' + base + '/authorization')).status, 401)
  assert.equal((await request(base + '/authorization')).status, 404)
  const config = await request(base + '/configuration')
  assert.equal(config.status, 200)
  const state = (await config.json()).state
  const bad = await request(base + '/authorization', 'POST', {
    code: 'test-code',
    state: 'wrong-state-value-'.repeat(3),
  })
  assert.equal(bad.status, 400)
  assert.equal(exchanges, 0)
  const connected = await request(base + '/authorization', 'POST', { code: 'test-code', state })
  assert.equal(connected.status, 201, await connected.text())
  assert.equal(
    (await request(base + '/authorization', 'POST', { code: 'test-code', state })).status,
    400,
    'OAuth state cannot be replayed'
  )
  const [stored] =
    await sql`select access_encrypted from openstead.github_authorizations where user_id=${user.id}`
  assert.ok(!stored.access_encrypted.includes(token))
  assert.equal(openGitHubToken(stored.access_encrypted), token)
  assert.notEqual(
    sealGitHubToken(token),
    sealGitHubToken(token),
    'token encryption uses fresh nonces'
  )
  const repos = await request(base + '/repositories')
  assert.equal(repos.status, 200)
  const list = (await repos.json()).repositories
  assert.equal(list.length, 1)
  assert.equal(list[0].installation_id, 570060)
  const branch = await request(base + '/repositories/570061/branches/feature%2Fexample')
  assert.equal(branch.status, 200)
  assert.equal((await branch.json()).name, 'feature/example')
  const settings = {
    project_ref: fixture.ref,
    installation_id: 570060,
    repository_id: 570061,
    workdir: '.',
    new_branch_per_pr: false,
  }
  assert.equal(
    (await request(base + '/connections', 'POST', { ...settings, installation_id: 999999 })).status,
    404
  )
  const result = await request(base + '/connections', 'POST', settings)
  assert.equal(result.status, 201, await result.clone().text())
  connectionId = Number((await result.json()).id)
  const cfg = await request(base + '/connections/' + connectionId + '/config')
  assert.equal(cfg.status, 200, await cfg.clone().text())
  assert.equal((await cfg.json()).config.api.max_rows, 1000)
  assert.equal(
    (await request(base + '/connections/' + connectionId, 'PATCH', { workdir: '../../outside' }))
      .status,
    400
  )
  assert.equal(
    (await request(base + '/authorization', 'DELETE')).status,
    409,
    'connected projects must disconnect first'
  )
  const webhookBody = JSON.stringify({
    installation: { id: 570060 },
    repository: { id: 570061 },
    ref: 'refs/heads/main',
  })
  const signature =
    'sha256=' +
    createHmac('sha256', process.env.OPENSTEAD_GITHUB_WEBHOOK_SECRET!)
      .update(webhookBody)
      .digest('hex')
  assert.equal(
    validGitHubSignature(
      Buffer.from(webhookBody + 'x'),
      signature,
      process.env.OPENSTEAD_GITHUB_WEBHOOK_SECRET!
    ),
    false
  )
  const webhook = () =>
    app.request('http://localhost:8083/integrations/github/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signature,
        'x-github-delivery': delivery,
        'x-github-event': 'push',
      },
      body: webhookBody,
    })
  assert.equal((await webhook()).status, 202)
  const duplicate = await webhook()
  assert.equal((await duplicate.json()).duplicate, true)
  assert.equal(
    (
      await app.request('http://localhost:8083/integrations/github/webhook', {
        method: 'POST',
        body: webhookBody,
      })
    ).status,
    401
  )
  assert.equal((await request(base + '/connections/' + connectionId, 'DELETE')).status, 200)
  connectionId = undefined
  async function signedEvent(event: string, payload: Record<string, unknown>) {
    const id = randomUUID()
    deliveries.add(id)
    const body = JSON.stringify(payload)
    return app.request('http://localhost:8083/integrations/github/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256':
          'sha256=' +
          createHmac('sha256', process.env.OPENSTEAD_GITHUB_WEBHOOK_SECRET!)
            .update(body)
            .digest('hex'),
        'x-github-delivery': id,
        'x-github-event': event,
      },
      body,
    })
  }
  for (const event of ['installation_repositories', 'installation']) {
    const created = await request(base + '/connections', 'POST', settings)
    assert.equal(created.status, 201)
    connectionId = Number((await created.json()).id)
    const renamed = await signedEvent('repository', {
      action: 'renamed',
      installation: { id: 570060 },
      repository: { id: 570061, full_name: 'openstead-test/renamed', default_branch: 'next' },
    })
    assert.equal(renamed.status, 202)
    const [updated] =
      await sql`select repository_name,default_branch from openstead.github_connections where id=${connectionId}`
    assert.equal(updated.repository_name, 'openstead-test/renamed')
    assert.equal(updated.default_branch, 'next')
    const removed = await signedEvent(event, {
      action: event === 'installation' ? 'deleted' : 'removed',
      installation: { id: 570060 },
      repositories_removed: [{ id: 570061 }],
    })
    assert.equal(removed.status, 202)
    const remaining =
      await sql`select id from openstead.github_connections where id=${connectionId}`
    assert.equal(remaining.length, 0, 'revoked repository access disconnects the project')
    connectionId = undefined
  }
  assert.equal((await request(base + '/authorization', 'DELETE')).status, 200)
  assert.equal((await request(base + '/authorization')).status, 404)
  console.log(
    'F060 API contract checks passed using a simulated GitHub transport: one-time OAuth state, encrypted tokens, installation-scoped repositories, branches/config, disconnect, signed webhook replay protection. Live GitHub App acceptance remains unverified.'
  )
} finally {
  globalThis.fetch = nativeFetch
  if (connectionId)
    await sql`delete from openstead.github_connections where id=${connectionId} and project_ref=${fixture.ref}`
  await sql`delete from openstead.github_authorizations where user_id=${user.id} and sender_id=570060`
  await sql`delete from openstead.github_webhook_deliveries where id in ${sql([...deliveries])}`
  await sql.end()
}
