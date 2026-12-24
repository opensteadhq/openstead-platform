import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID, createHmac } from 'node:crypto'
import { app } from '../src/app.ts'
import { migrate, sql } from '../src/database.ts'
import { openRuntimeSecrets, sealRuntimeSecrets } from '../src/project-runtime.ts'
import { config } from '../src/config.ts'
const fixture = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(fixture.ref, 'ed8e9bc6f07a67cc376c')
await migrate()
const actualFetch = globalThis.fetch
const session = await (
  await actualFetch('http://127.0.0.1:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: fixture.email, password: fixture.password }),
  })
).json()
assert.ok(session.access_token)
const configuration = 'icfg_F062' + randomUUID().replaceAll('-', ''),
  remote = 'prj_F062' + randomUUID().replaceAll('-', '')
let codeUsed = false,
  environmentWrites = 0,
  remoteRemoved = false
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input))
  if (url.hostname !== 'api.vercel.com') return actualFetch(input, init)
  if (url.pathname === '/v2/oauth/access_token') {
    const form = new URLSearchParams(String(init?.body))
    if (form.get('grant_type') === 'authorization_code') {
      assert.equal(codeUsed, false)
      codeUsed = true
    }
    return Response.json({
      access_token: 'disposable-provider-token',
      installation_id: configuration,
      user_id: 'f062-test',
      team_id: null,
      expires_in: 3600,
    })
  }
  if (url.pathname === '/v9/projects')
    return Response.json({
      projects: [{ id: remote, name: 'F062 disposable' }],
      pagination: { next: null },
    })
  if (url.pathname === `/v9/projects/${remote}`)
    return Response.json({ id: remote, name: 'F062 disposable' })
  if (url.pathname === `/v10/projects/${remote}/env`) {
    if (init?.method === 'POST') {
      environmentWrites++
      const values = JSON.parse(String(init.body))
      assert.deepEqual(
        values.map((v: { key: string }) => v.key),
        ['NEXT_PUBLIC_OPENSTEAD_URL', 'NEXT_PUBLIC_OPENSTEAD_PUBLISHABLE_KEY']
      )
      assert.ok(values[1].value.startsWith('os_publishable_'))
      assert.deepEqual(values[1].target, ['preview'])
    }
    return remoteRemoved ? new Response(null, { status: 404 }) : Response.json({ envs: [] })
  }
  throw Error('Unexpected Vercel request ' + url.pathname)
}
const call = (path: string, method = 'GET', body?: unknown, authenticated = true) =>
  app.request('http://localhost:8083' + path, {
    method,
    headers: {
      ...(authenticated ? { authorization: 'Bearer ' + session.access_token } : {}),
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
let id: string | undefined, connection: string | undefined
try {
  const profile = await call('/platform/profile')
  assert.equal(profile.status, 200)
  assert.ok(!(await profile.json()).disabled_features.includes('integrations:vercel'))
  assert.equal((await call('/platform/integrations', 'GET', undefined, false)).status, 401)
  const installed = await call('/platform/integrations/vercel', 'POST', {
    code: 'disposable-code',
    configuration_id: configuration,
    organization_slug: fixture.org,
    metadata: {},
    source: 'marketplace',
  })
  assert.equal(installed.status, 201, await installed.clone().text())
  id = (await installed.json()).id
  const list = await call('/platform/integrations/' + fixture.org)
  assert.equal(list.status, 200)
  assert.ok((await list.json()).some((i: { id: string }) => i.id === id))
  const projects = await call('/platform/integrations/vercel/projects/' + id)
  assert.equal(projects.status, 200)
  assert.equal((await projects.json()).projects[0].id, remote)
  const created = await call('/platform/integrations/vercel/connections', 'POST', {
    organization_integration_id: id,
    connection: { foreign_project_id: remote, supabase_project_ref: fixture.ref, metadata: {} },
  })
  assert.equal(created.status, 201, await created.clone().text())
  connection = (await created.json()).id
  const update = await call('/platform/integrations/vercel/connections/' + connection, 'PATCH', {
    env_sync_targets: ['preview'],
    public_env_var_prefix: 'NEXT_PUBLIC_',
  })
  assert.equal(update.status, 200)
  const sync = await call(
    '/platform/integrations/vercel/connections/' + connection + '/sync-envs',
    'POST'
  )
  const isLocal = new URL(config.SITE_URL).hostname === 'localhost'
  assert.equal(sync.status, isLocal ? 409 : 200, await sync.clone().text())
  assert.equal(environmentWrites, isLocal ? 0 : 1)
  if (!isLocal)
    assert.equal(
      (
        await call('/platform/integrations/vercel/connections/' + connection, 'PATCH', {
          env_sync_targets: ['preview'],
          public_env_var_prefix: 'PUBLIC_',
        })
      ).status,
      409
    )
  const [before] =
    await sql`select api_key_id from openstead.vercel_connections where id=${connection!}`
  assert.equal((await call('/platform/integrations/vercel/projects/' + randomUUID())).status, 404)
  remoteRemoved = true
  assert.equal(
    (await call('/platform/integrations/vercel/connections/' + connection, 'DELETE')).status,
    204
  )
  connection = undefined
  if (before.api_key_id) {
    const [project] =
      await sql`select runtime_secrets from openstead.projects where ref=${fixture.ref}`
    assert.ok(
      !openRuntimeSecrets(project.runtime_secrets).apiKeys.some(
        (key) => key.id === before.api_key_id
      ),
      'disconnect revokes its dedicated key'
    )
  }
  const event = JSON.stringify({
    id: 'f062-' + randomUUID(),
    type: 'integration-configuration.removed',
    createdAt: Date.now(),
    payload: { configuration: { id: configuration } },
  })
  const webhook = (signature: string) =>
    app.request('http://localhost:8083/integrations/vercel/webhook', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-vercel-signature': signature },
      body: event,
    })
  assert.equal((await webhook('0'.repeat(40))).status, 401)
  const signature = createHmac('sha1', process.env.OPENSTEAD_VERCEL_CLIENT_SECRET!)
    .update(event)
    .digest('hex')
  assert.equal((await webhook(signature)).status, 200)
  assert.equal((await webhook(signature)).status, 200)
  assert.equal((await sql`select id from openstead.vercel_installations where id=${id!}`).length, 0)
  console.log(
    'F062 passed: install, scoped list, remote projects, connect/update/disconnect, environment sync or localhost denial, key revocation, signed uninstall and authentication. Provider HTTP is mocked; live installation remains separate.'
  )
} finally {
  globalThis.fetch = actualFetch
  if (connection)
    await sql.begin(async (tx) => {
      const [project] =
        await tx`select runtime_secrets from openstead.projects where ref=${fixture.ref} for update`
      const [row] =
        await tx`select api_key_id from openstead.vercel_connections where id=${connection!}`
      if (row?.api_key_id && project?.runtime_secrets) {
        const secrets = openRuntimeSecrets(project.runtime_secrets)
        secrets.apiKeys = secrets.apiKeys.filter((key) => key.id !== row.api_key_id)
        await tx`update openstead.projects set runtime_secrets=${sealRuntimeSecrets(secrets)} where ref=${fixture.ref}`
      }
      await tx`delete from openstead.vercel_connections where id=${connection!}`
    })
  if (id) await sql`delete from openstead.vercel_installations where id=${id}`
  await sql.end()
}
