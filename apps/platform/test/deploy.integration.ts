import assert from 'node:assert/strict'
import { randomUUID, createHmac } from 'node:crypto'
import { SignJWT } from 'jose'
import { test } from 'node:test'

process.env.OPENSTEAD_GITHUB_APP_SLUG = 'deploy-test-app'
process.env.OPENSTEAD_GITHUB_WEBHOOK_SECRET = 'deploy-local-test-secret-'.repeat(3)
const { app } = await import('../src/app.ts')
const { sql, migrate } = await import('../src/database.ts')
const { config } = await import('../src/config.ts')
const { sealGitHubToken } = await import('../src/github-client.ts')

test('Deploy imports authorized commits, enforces plan allowances and deduplicates pushes', async () => {
  assert.equal(
    new URL(config.DATABASE_URL).hostname,
    '127.0.0.1',
    'Use the isolated local database'
  )
  await migrate()
  const user = randomUUID(),
    session = randomUUID(),
    slug = 'deploy-test-' + randomUUID()
  const email = user + '@example.invalid'
  const token = await new SignJWT({ session_id: session, aal: 'aal1' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user)
    .setAudience('authenticated')
    .setIssuer(config.AUTH_ISSUER)
    .setExpirationTime('10m')
    .sign(new TextEncoder().encode(config.AUTH_JWT_SECRET))
  const originalFetch = globalThis.fetch
  let organizationId: number | undefined
  const delivery = randomUUID()
  const path = '/platform/organizations/' + slug + '/deploy/applications'
  const request = (method: string, body?: unknown) =>
    app.request('http://localhost:8083' + path, {
      method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  try {
    await sql`insert into auth.users(id,email,email_confirmed_at,created_at,updated_at) values(${user},${email},now(),now(),now())`
    await sql`insert into auth.sessions(id,user_id,created_at,updated_at) values(${session},${user},now(),now())`
    const [org] =
      await sql`insert into openstead.organizations(slug,name,billing_email) values(${slug},'Deploy test',${email}) returning id`
    organizationId = org.id
    await sql`insert into openstead.memberships(organization_id,user_id,role) values(${organizationId},${user},'owner')`
    await sql`insert into openstead.github_authorizations(user_id,sender_id,username,access_encrypted) values(${user},987654321,'deploy-test',${sealGitHubToken('test-only')})`
    globalThis.fetch = async (url, init) => {
      const href = String(url)
      if (href.includes('/user/installations?'))
        return Response.json({ installations: [{ id: 989898, app_slug: 'deploy-test-app' }] })
      if (href.includes('/user/installations/989898/repositories?'))
        return Response.json({
          repositories: [{ id: 989899, full_name: 'example/deploy-test', default_branch: 'main' }],
        })
      if (href.endsWith('/repos/example/deploy-test/branches/main'))
        return Response.json({ commit: { sha: 'a'.repeat(40) } })
      return originalFetch(url, init)
    }
    assert.equal((await app.request('http://localhost:8083' + path)).status, 401)
    const body = {
      name: 'test-app',
      repository_id: 989899,
      installation_id: 989898,
      branch: 'main',
      framework: 'Node.js',
      build: '',
      start: 'node index.js',
    }
    assert.equal((await request('POST', { ...body, repository_id: 1 })).status, 404)
    const created = await request('POST', body)
    assert.equal(created.status, 201, await created.clone().text())
    assert.equal((await created.json()).applications[0].deployments[0].commit, 'a'.repeat(40))
    assert.equal((await request('POST', { ...body, name: 'second-app' })).status, 402)
    const payload = JSON.stringify({
      repository: { id: 989899 },
      installation: { id: 989898 },
      ref: 'refs/heads/main',
      after: 'b'.repeat(40),
    })
    const signature =
      'sha256=' +
      createHmac('sha256', process.env.OPENSTEAD_GITHUB_WEBHOOK_SECRET!)
        .update(payload)
        .digest('hex')
    for (let i = 0; i < 2; i++) {
      const result = await app.request('http://localhost:8083/integrations/github/webhook', {
        method: 'POST',
        headers: {
          'x-hub-signature-256': signature,
          'x-github-delivery': delivery,
          'x-github-event': 'push',
        },
        body: payload,
      })
      assert.equal(result.status, 202, await result.clone().text())
    }
    const listed = await request('GET')
    assert.equal(listed.status, 200)
    const data = await listed.json()
    assert.equal(data.application_limit, 1)
    assert.equal(data.applications[0].deployments.length, 2)
    assert.equal(data.execution_enabled, false)
  } finally {
    globalThis.fetch = originalFetch
    if (organizationId) await sql`delete from openstead.organizations where id=${organizationId}`
    await sql`delete from openstead.github_webhook_deliveries where id=${delivery}`
    await sql`delete from auth.users where id=${user}`
    await sql.end()
  }
})
