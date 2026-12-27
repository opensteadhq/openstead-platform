import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import { readProductionNetwork, isRuntimePath } from '../src/production-network.ts'
import { runtimeRouting } from '../src/runtime-routing.ts'
const token = 'disposable-runtime-transport-'.repeat(3)
const control = readProductionNetwork({
  NODE_ENV: 'production',
  OPENSTEAD_SERVICE_ROLE: 'control',
  OPENSTEAD_PUBLIC_API_URL: 'https://api.example.test',
  OPENSTEAD_RUNTIME_ORIGIN: 'https://runtime.example.test',
  OPENSTEAD_RUNTIME_TOKEN: token,
})
test('production refuses cleartext endpoints, missing credentials and origin paths', () => {
  for (const overrides of [
    { OPENSTEAD_RUNTIME_ORIGIN: 'http://runtime.example.test' },
    { OPENSTEAD_RUNTIME_ORIGIN: 'https://runtime.example.test/account' },
    { OPENSTEAD_RUNTIME_ORIGIN: 'https://user:password@runtime.example.test' },
    { OPENSTEAD_RUNTIME_TOKEN: undefined },
    { OPENSTEAD_PUBLIC_API_URL: 'http://api.example.test' },
  ])
    assert.throws(() => readProductionNetwork({ NODE_ENV: 'production', ...control, ...overrides }))
})
test('only project routes are delegated, never account settings or third-party URLs', () => {
  for (const path of [
    '/platform/projects',
    '/v1/projects/123',
    '/platform/pg-meta/0123456789abcdef0123/query',
    '/project/0123456789abcdef0123/storage/v1/object',
    '/platform/backup-downloads/abc123',
  ])
    assert.equal(isRuntimePath(path), true, path)
  for (const path of [
    '/platform/profile',
    '/platform/organizations',
    '/v1/oauth/token',
    '//evil.test/project',
    '/platform/projects-evil',
  ])
    assert.equal(isRuntimePath(path), false, path)
})
test('runtime transport requires its credential and preserves user authorization checks', async () => {
  const app = new Hono()
  app.use('*', runtimeRouting({ ...control, OPENSTEAD_SERVICE_ROLE: 'runtime' }))
  app.get('/platform/projects', (c) =>
    c.json(
      { userAuthorization: c.req.header('authorization') },
      c.req.header('authorization') === 'Bearer user-token' ? 200 : 403
    )
  )
  app.get('/platform/profile', (c) => c.text('must not be accessible'))
  assert.equal((await app.request('/platform/projects')).status, 401)
  assert.equal(
    (await app.request('/platform/projects', { headers: { 'x-openstead-runtime-token': 'wrong' } }))
      .status,
    401
  )
  const headers = { 'x-openstead-runtime-token': token }
  assert.equal((await app.request('/platform/projects', { headers })).status, 403)
  assert.equal((await app.request('/platform/profile', { headers })).status, 404)
  assert.equal(
    (
      await app.request('/platform/projects', {
        headers: { ...headers, authorization: 'Bearer user-token' },
      })
    ).status,
    200
  )
})
test('control forwards the body and user authorization without trusting an injected transport credential', async () => {
  let calls = 0
  const app = new Hono()
  app.use(
    '*',
    runtimeRouting(control, async (input, init) => {
      calls++
      assert.equal(String(input), 'https://runtime.example.test/platform/projects?source=dashboard')
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('x-openstead-runtime-token'), token)
      assert.equal(headers.get('authorization'), 'Bearer user-token')
      assert.equal(init?.redirect, 'manual')
      assert.equal(new TextDecoder().decode(init?.body as ArrayBuffer), '{"name":"example"}')
      return Response.json({ accepted: true }, { status: 201 })
    })
  )
  app.get('/platform/profile', (c) => c.text('local account'))
  const response = await app.request('/platform/projects?source=dashboard', {
    method: 'POST',
    headers: { authorization: 'Bearer user-token', 'x-openstead-runtime-token': 'injected' },
    body: '{"name":"example"}',
  })
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), { accepted: true })
  assert.equal(await (await app.request('/platform/profile')).text(), 'local account')
  assert.equal(calls, 1)
})
test('unavailable runtime fails without falling through to local Docker', async () => {
  const app = new Hono()
  app.use(
    '*',
    runtimeRouting(control, async () => {
      throw Error('private transport detail')
    })
  )
  app.all('*', (c) => c.text('unsafe local fallback'))
  const response = await app.request('/platform/projects')
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), {
    message: 'Project runtime is unavailable. Try again shortly.',
  })
})

test('host preflight rejects kernels without enforced resource limits', async () => {
  const { validateRuntimeHost } = await import('../src/runtime-preflight.ts')
  const host = {
    OSType: 'linux',
    MemoryLimit: true,
    PidsLimit: true,
    CpuCfsQuota: true,
    CgroupVersion: '2',
    SecurityOptions: ['name=seccomp,profile=builtin'],
  }
  assert.doesNotThrow(() => validateRuntimeHost(host))
  for (const missing of [
    { MemoryLimit: false },
    { PidsLimit: false },
    { CpuCfsQuota: false },
    { CgroupVersion: '1' },
    { SecurityOptions: [] },
  ])
    assert.throws(() => validateRuntimeHost({ ...host, ...missing }))
})

test('production host provisioning cannot silently enable the development Docker adapter', async () => {
  const { readRuntimeConfiguration } = await import('../src/runtime-configuration.ts')
  const host = {
    NODE_ENV: 'production',
    OPENSTEAD_SERVICE_ROLE: 'runtime',
    OPENSTEAD_PROJECT_PROVISIONER: 'host',
    OPENSTEAD_RUNTIME_TOKEN: token,
    OPENSTEAD_PUBLIC_API_URL: 'https://api.example.test',
    OPENSTEAD_RUNTIME_REGION: 'fi-hel1',
    OPENSTEAD_RUNTIME_REGION_NAME: 'Helsinki',
    OPENSTEAD_POSTGRES_IMAGE: 'ghcr.io/opensteadhq/postgres@sha256:' + 'a'.repeat(64),
    OPENSTEAD_AUTH_IMAGE: 'ghcr.io/opensteadhq/openstead-auth@sha256:' + 'b'.repeat(64),
    OPENSTEAD_EDGE_DIR: '/var/lib/openstead/functions',
    OPENSTEAD_AUTH_LOG_DIR: '/var/lib/openstead/auth-logs',
    OPENSTEAD_BACKUP_DIR: '/var/lib/openstead/backups',
    OPENSTEAD_EDGE_LOG_DIR: '/var/lib/openstead/edge-logs',
    OPENSTEAD_SERVICE_LOG_DIR: '/var/lib/openstead/service-logs',
    OPENSTEAD_ETL_USAGE_DIR: '/var/lib/openstead/pipeline-usage',
  }
  assert.equal(readRuntimeConfiguration(host, 'linux').OPENSTEAD_PROJECT_PROVISIONER, 'docker')
  for (const overrides of [
    { OPENSTEAD_SERVICE_ROLE: 'control', OPENSTEAD_RUNTIME_ORIGIN: 'https://runtime.example.test' },
    { OPENSTEAD_PROJECT_PROVISIONER: 'docker' },
    { OPENSTEAD_POSTGRES_IMAGE: 'postgres:latest' },
    { OPENSTEAD_DOCKER_CONTEXT: 'remote' },
    { OPENSTEAD_RUNTIME_REGION: 'local' },
    { OPENSTEAD_BACKUP_DIR: undefined },
  ])
    assert.throws(() => readRuntimeConfiguration({ ...host, ...overrides }, 'linux'))
  assert.throws(() => readRuntimeConfiguration(host, 'darwin'))
})

test('Realtime relay preserves the handshake credential and carries messages in both directions', async () => {
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const { WebSocket, WebSocketServer } = await import('ws')
  const { attachRemoteRuntimeUpgrades } = await import('../src/runtime-websocket.ts')
  const upstream = createServer()
  const endpoint = new WebSocketServer({ server: upstream })
  endpoint.on('connection', (socket, request) => {
    assert.equal(request.headers['x-openstead-runtime-token'], token)
    assert.equal(request.headers.authorization, 'Bearer user-token')
    assert.equal(
      request.url,
      '/project/0123456789abcdef0123/realtime/v1/websocket?apikey=public-test'
    )
    socket.on('message', (data, binary) => socket.send(data, { binary }))
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const address = upstream.address()
  assert.ok(address && typeof address !== 'string')
  const proxy = createServer()
  attachRemoteRuntimeUpgrades(proxy, {
    ...control,
    OPENSTEAD_RUNTIME_ORIGIN: `http://127.0.0.1:${address.port}`,
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const proxyAddress = proxy.address()
  assert.ok(proxyAddress && typeof proxyAddress !== 'string')
  const client = new WebSocket(
    `ws://127.0.0.1:${proxyAddress.port}/project/0123456789abcdef0123/realtime/v1/websocket?apikey=public-test`,
    {
      headers: { authorization: 'Bearer user-token', 'x-openstead-runtime-token': 'spoofed' },
    }
  )
  try {
    await once(client, 'open')
    let response = once(client, 'message')
    client.send('Openstead relay acceptance')
    assert.equal((await response)[0].toString(), 'Openstead relay acceptance')
    response = once(client, 'message')
    client.send(Buffer.from([1, 2, 3]))
    assert.deepEqual((await response)[0], Buffer.from([1, 2, 3]))
  } finally {
    client.terminate()
    for (const socket of endpoint.clients) socket.terminate()
    endpoint.close()
    await Promise.all([
      new Promise<void>((resolve) => proxy.close(() => resolve())),
      new Promise<void>((resolve) => upstream.close(() => resolve())),
    ])
  }
})

test('runtime endpoint refresh refuses cross-project ownership and public container bindings', async () => {
  const { ownedRuntimePort } = await import('../src/runtime-endpoints.ts')
  const ref = '0123456789abcdef0123',
    name = `openstead-project-${ref}-storage`
  const record = {
    Name: '/' + name,
    Config: { Labels: { 'openstead.project': ref } },
    State: { Running: true },
    NetworkSettings: { Ports: { '5000/tcp': [{ HostIp: '127.0.0.1', HostPort: '49538' }] } },
  }
  assert.equal(ownedRuntimePort([record], ref, name, 5000), 49538)
  assert.equal(ownedRuntimePort([{ ...record, State: { Running: false } }], ref, name, 5000), null)
  assert.equal(ownedRuntimePort([record], ref, name, 5001), null)
  assert.throws(() =>
    ownedRuntimePort(
      [{ ...record, Config: { Labels: { 'openstead.project': 'a'.repeat(20) } } }],
      ref,
      name,
      5000
    )
  )
  assert.throws(() =>
    ownedRuntimePort(
      [
        {
          ...record,
          NetworkSettings: { Ports: { '5000/tcp': [{ HostIp: '0.0.0.0', HostPort: '49538' }] } },
        },
      ],
      ref,
      name,
      5000
    )
  )
})

test('runtime rejects requests for a project assigned to a different host', async () => {
  const ref = '0123456789abcdef0123'
  const settings = readProductionNetwork({
    ...control,
    OPENSTEAD_SERVICE_ROLE: 'runtime',
    OPENSTEAD_RUNTIME_EXCLUDED_PROJECTS: ref,
    OPENSTEAD_PROJECT_DOMAIN: 'projects.example.test',
  })
  const app = new Hono()
  app.use('*', runtimeRouting(settings))
  app.all('*', (c) => c.text('local'))
  const headers = { 'x-openstead-runtime-token': token }
  assert.equal((await app.request('/platform/projects/' + ref, { headers })).status, 503)
  assert.equal((await app.request('/platform/pg-meta/' + ref + '/query', { headers })).status, 503)
  assert.equal(
    (await app.request('https://' + ref + '.projects.example.test/project/' + ref + '/rest/v1')).status,
    503
  )
  assert.equal((await app.request('/platform/projects/aaaaaaaaaaaaaaaaaaaa', { headers })).status, 200)
})
