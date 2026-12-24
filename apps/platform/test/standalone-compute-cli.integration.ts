import assert from 'node:assert/strict'
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const fixture = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
assert.equal(fixture.ref, 'ed8e9bc6f07a67cc376c')
const auth = await (
  await fetch('http://127.0.0.1:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: fixture.email, password: fixture.password }),
  })
).json()
const dir = await mkdtemp(join(tmpdir(), 'openstead-f058-cli-')),
  name = 'f058-cli-' + Date.now(),
  script = fileURLToPath(new URL('../scripts/compute.ts', import.meta.url))
const env = {
  ...process.env,
  OPENSTEAD_PROJECT_REF: fixture.ref,
  OPENSTEAD_ACCESS_TOKEN: auth.access_token,
  OPENSTEAD_API_URL: 'http://127.0.0.1:8083',
}
const cli = (...args: string[]) =>
  promisify(execFile)(process.execPath, [script, ...args], {
    cwd: dir,
    env,
    timeout: 60000,
    maxBuffer: 100000,
  })
const root = `http://127.0.0.1:8083/v2/projects/${fixture.ref}/compute/${name}`
async function detail() {
  const response = await fetch(root, { headers: { authorization: 'Bearer ' + auth.access_token } })
  return response.status === 404 ? undefined : (await response.json()).data
}
let created = false
try {
  await cli('new', name, '--runtime', 'deno', '--exposure', 'public')
  await writeFile(join(dir, 'openstead', 'compute', name, '.env'), 'SHOULD_NOT_UPLOAD=disposable\n')
  const result = await cli('push', name)
  assert.equal(JSON.parse(result.stdout).data.attributes.build_state, 'building')
  created = true
  let row
  for (let n = 0; n < 80; n++) {
    row = await detail()
    if (row && row.attributes.build_state !== 'building') break
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  assert.equal(row?.attributes.build_state, 'active', JSON.stringify(row))
  const invoked = await fetch(`http://127.0.0.1:8083/project/${fixture.ref}/compute/v1/${name}`)
  assert.equal(invoked.status, 200)
  assert.equal((await invoked.json()).hello, 'Openstead')
  const listed = await cli('list')
  assert.ok(JSON.parse(listed.stdout).data.some((i: { id: string }) => i.id === name))
  const logs = await cli('logs', name, '--kind', 'builds')
  assert.ok(JSON.parse(logs.stdout).result.length > 0)
  console.log(
    'F058 CLI scaffolding, source upload, deployment, invocation, listing and log retrieval passed.'
  )
} finally {
  if (created) {
    await cli('delete', name)
    for (let n = 0; n < 80; n++) {
      if (!(await detail())) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    assert.equal(await detail(), undefined)
  }
  await rm(dir, { recursive: true, force: true })
}
