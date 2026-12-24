import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { sql } from '../src/database.ts'
import { docker } from '../src/project-runtime.ts'
const fixture = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(fixture.ref, 'ed8e9bc6f07a67cc376c')
const name = 'f058-' + randomUUID().slice(0, 8),
  root = 'http://127.0.0.1:8083',
  base = `/v2/projects/${fixture.ref}/compute/${name}`
const session = await (
  await fetch('http://127.0.0.1:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: fixture.email, password: fixture.password }),
  })
).json()
async function request(path: string, method = 'GET', body?: unknown) {
  return fetch(root + path, {
    method,
    headers: {
      authorization: 'Bearer ' + session.access_token,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(90000),
  })
}
async function deploy(
  content: string,
  exposure: 'public' | 'private' = 'public',
  instances = 1,
  runtime: 'deno' | 'node' | 'dockerfile' = 'deno'
) {
  const response = await request(base + '/uploads', 'POST')
  assert.equal(response.status, 201, await response.clone().text())
  const upload = (await response.json()).data
  const body = {
    files: [
      { name: runtime === 'deno' ? 'main.ts' : 'index.js', content },
      ...(runtime === 'dockerfile'
        ? [
            {
              name: 'Dockerfile',
              content:
                'FROM node:24-slim\nWORKDIR /app\nCOPY index.js ./index.js\nCMD ["node","index.js"]\n',
            },
          ]
        : []),
    ],
  }
  const uploaded = await fetch(upload.attributes.url, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  assert.equal(uploaded.status, 204, await uploaded.text())
  assert.equal(
    (
      await fetch(upload.attributes.url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    ).status,
    404,
    'upload capabilities are single-use'
  )
  const result = await request(base + '/deploy', 'POST', {
    data: {
      type: 'project_compute_instance',
      attributes: {
        spec: { runtime, size: '2gb-1vcpu', exposure, instances, secrets_scope: 'none' },
        context_upload_id: upload.id,
      },
    },
  })
  assert.equal(result.status, 202, await result.clone().text())
  for (let n = 0; n < 100; n++) {
    const r = await request(base)
    assert.ok(r.ok)
    const row = (await r.json()).data
    if (row.attributes.build_state !== 'building') return row
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw Error('Compute deployment did not settle')
}
try {
  const row = await deploy(
    `Deno.serve(()=>{console.log('f058-output-ok');return Response.json({version:1,key:Deno.env.get('OPENSTEAD_SERVICE_ROLE_KEY')??null})})`,
    'public',
    2
  )
  assert.equal(row.attributes.build_state, 'active', JSON.stringify(row))
  assert.equal(row.attributes.instances.ready, 2)
  const response = await fetch(`${root}/project/${fixture.ref}/compute/v1/${name}`)
  assert.equal(response.status, 200, await response.clone().text())
  assert.deepEqual(await response.json(), { version: 1, key: null })
  const [instance] =
    await sql`select * from openstead.compute_instances where project_ref=${fixture.ref} and name=${name}`
  const containers = JSON.parse(
    await docker(['inspect', ...instance.containers.map((c: { name: string }) => c.name)])
  )
  for (const container of containers) {
    assert.equal(container.HostConfig.Memory, 2 * 1024 ** 3)
    assert.equal(container.HostConfig.NanoCpus, 1000000000)
    assert.equal(container.HostConfig.ReadonlyRootfs, true)
    assert.ok(!container.Mounts.some((m: { Source: string }) => m.Source.includes('docker.sock')))
  }
  const failed = await deploy(`throw new Error('f058-expected-build-failure')`)
  assert.equal(failed.attributes.build_state, 'failed')
  const preserved = await fetch(`${root}/project/${fixture.ref}/compute/v1/${name}`)
  assert.equal(preserved.status, 200)
  assert.equal((await preserved.json()).version, 1)
  const node = await deploy(
    `require('node:http').createServer((req,res)=>{console.log('f058-node-output');res.setHeader('content-type','application/json');res.end(JSON.stringify({runtime:'node'}))}).listen(8080,'0.0.0.0')`,
    'public',
    1,
    'node'
  )
  assert.equal(node.attributes.build_state, 'active', JSON.stringify(node))
  assert.equal(
    (await (await fetch(`${root}/project/${fixture.ref}/compute/v1/${name}`)).json()).runtime,
    'node'
  )
  const built = await deploy(
    `require('node:http').createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({runtime:'dockerfile'}))}).listen(8080,'0.0.0.0')`,
    'public',
    1,
    'dockerfile'
  )
  assert.equal(built.attributes.build_state, 'active', JSON.stringify(built))
  assert.equal(
    (await (await fetch(`${root}/project/${fixture.ref}/compute/v1/${name}`)).json()).runtime,
    'dockerfile'
  )
  const priv = await deploy(
    `console.log('f058-private-output');setInterval(()=>{},1000);`,
    'private'
  )
  assert.equal(priv.attributes.build_state, 'active', JSON.stringify(priv))
  assert.equal((await fetch(`${root}/project/${fixture.ref}/compute/v1/${name}`)).status, 404)
  const params = new URLSearchParams({
    stream: 'builds',
    start: new Date(Date.now() - 600000).toISOString(),
    end: new Date(Date.now() + 1000).toISOString(),
  })
  const logs = await request(base + '/logs?' + params)
  assert.ok(logs.ok)
  assert.ok((await logs.json()).result.some((r: { severity: string }) => r.severity === 'ERROR'))
  assert.equal((await fetch(root + base)).status, 401)
  console.log(
    'F058 native checks passed: upload ownership/single use, public replicas, resource isolation, failed-deploy rollback, private endpoint isolation, logs, unauthorized denial.'
  )
} finally {
  const response = await request(base, 'DELETE')
  assert.ok(response.ok || response.status === 409)
  for (let n = 0; n < 60; n++) {
    const r = await request(base)
    if (r.status === 404) break
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  const remaining =
    await sql`select id from openstead.compute_instances where project_ref=${fixture.ref} and name=${name}`
  assert.equal(remaining.length, 0, 'disposable Compute cleanup completed')
  await sql.end()
}
