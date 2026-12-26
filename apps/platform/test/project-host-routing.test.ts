import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import { test } from 'node:test'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { readProductionNetwork, publicProjectBaseUrl } from '../src/production-network.ts'
import { routeProjectHost } from '../src/project-host-routing.ts'
import { runtimeRouting } from '../src/runtime-routing.ts'

const token = 'disposable-runtime-transport-'.repeat(3)
const ref = '0123456789abcdef0123'
const otherRef = 'abcdef0123456789abcd'
const settings = readProductionNetwork({
  OPENSTEAD_SERVICE_ROLE: 'runtime',
  OPENSTEAD_RUNTIME_TOKEN: token,
  OPENSTEAD_PUBLIC_API_URL: 'https://api.openstead.tech',
  OPENSTEAD_PROJECT_DOMAIN: 'ostead.click',
})
const host = publicProjectBaseUrl(ref, settings)

const app = new Hono()
app.use('*', runtimeRouting(settings))
app.all('/project/:ref/*', async (c) =>
  c.json({
    ref: c.req.param('ref'),
    path: new URL(c.req.url).pathname,
    query: new URL(c.req.url).search,
    authorization: c.req.header('authorization'),
    body: await c.req.text(),
  })
)
app.get('/platform/profile', (c) => c.text('management'))
const fetchProject = routeProjectHost(app.fetch, settings)

test('maps project service URLs to the same gateway without losing headers or payloads', async () => {
  for (const path of [
    '/auth/v1/token',
    '/rest/v1/items',
    '/graphql/v1',
    '/storage/v1/object/bucket/a%20b',
    '/storage/v1/s3/bucket/file',
    '/functions/v1/hello',
    '/realtime/v1/api/broadcast',
  ]) {
    const response = await fetchProject(new Request(host + path + '?test=%2F', {
      method: 'POST',
      body: 'payload',
      headers: { authorization: 'Bearer fixture' },
    }))
    assert.equal(response.status, 200, path)
    assert.deepEqual(await response.json(), {
      ref,
      path: '/project/' + ref + path,
      query: '?test=%2F',
      authorization: 'Bearer fixture',
      body: 'payload',
    })
  }
})

test('rejects management paths, project overrides, nested hosts, and forged forwarded hosts', async () => {
  for (const address of [
    host + '/platform/profile',
    host + '/project/' + otherRef + '/rest/v1',
    'https://ostead.click/rest/v1',
    'https://nested.' + ref + '.ostead.click/rest/v1',
    host + '/rest/v10',
  ]) {
    assert.equal((await fetchProject(new Request(address))).status, 404, address)
  }
  const legacy = new Request('https://runtime.openstead.tech/project/' + ref + '/rest/v1', {
    headers: { 'x-forwarded-host': ref + '.ostead.click' },
  })
  assert.equal((await fetchProject(legacy)).status, 401)
})

test('keeps the existing authenticated transport and legacy URL fallback', async () => {
  const legacy = new Request('https://runtime.openstead.tech/project/' + ref + '/rest/v1', {
    headers: { 'x-openstead-runtime-token': token },
  })
  assert.equal((await fetchProject(legacy)).status, 200)
  assert.equal(
    publicProjectBaseUrl(ref, { ...settings, OPENSTEAD_PROJECT_DOMAIN: undefined }),
    'https://api.openstead.tech/project/' + ref
  )
})

test('forwards a chunked upload from the Node HTTP adapter', async () => {
  const uploadApp = new Hono()
  uploadApp.use('*', runtimeRouting(settings))
  uploadApp.put('/project/:ref/storage/v1/object/*', async (c) =>
    c.json({
      path: new URL(c.req.url).pathname,
      bytes: Array.from(new Uint8Array(await c.req.arrayBuffer())),
    })
  )
  const server = serve({
    fetch: routeProjectHost(uploadApp.fetch, settings),
    hostname: '127.0.0.1',
    port: 0,
  })
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const response = await new Promise<{ status?: number; body: string }>((resolve, reject) => {
      const outgoing = request(
        {
          hostname: '127.0.0.1',
          port: address.port,
          method: 'PUT',
          path: '/storage/v1/object/bucket/a%20b',
          headers: { host: new URL(host).host },
        },
        (incoming) => {
          let body = ''
          incoming.on('data', (chunk) => { body += chunk })
          incoming.on('error', reject)
          incoming.on('end', () => resolve({ status: incoming.statusCode, body }))
        }
      )
      outgoing.on('error', reject)
      outgoing.write(Buffer.from([0, 255, 7]))
      outgoing.end(Buffer.from([22, 35]))
    })
    assert.equal(response.status, 200)
    assert.deepEqual(JSON.parse(response.body), {
      path: '/project/' + ref + '/storage/v1/object/bucket/a%20b',
      bytes: [0, 255, 7, 22, 35],
    })
  } finally {
    server.close()
  }
})

test('routes the project home path through the runtime gateway', async () => {
  const rootApp = new Hono()
  rootApp.use('*', runtimeRouting(settings))
  rootApp.get('/project/:ref/', (c) => c.json({ ref: c.req.param('ref') }))
  const result = await routeProjectHost(rootApp.fetch, settings)(new Request(host + '/'))
  assert.equal(result.status, 200)
  assert.deepEqual(await result.json(), { ref })
})
