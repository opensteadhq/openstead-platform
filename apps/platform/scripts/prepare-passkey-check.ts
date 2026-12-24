import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { sql } from '../src/database.ts'
const fixture = z
  .object({
    ref: z.string().regex(/^[a-f0-9]{20}$/),
    email: z.string().email(),
    password: z.string(),
  })
  .parse(JSON.parse(await readFile(z.string().parse(process.env.OPENSTEAD_AUTH_FIXTURE), 'utf8')))
const [project] = await sql`select name from openstead.projects where ref=${fixture.ref}`
await sql.end()
if (project?.name !== 'F041-F045 Browser Auth')
  throw Error('Use only the disposable Auth acceptance fixture.')
const account = await (
  await fetch('http://localhost:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: fixture.email, password: fixture.password }),
  })
).json()
if (!account.access_token) throw Error('Local account login failed.')
async function request(path: string, method = 'GET', body?: unknown) {
  const r = await fetch('http://localhost:8083' + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + account.access_token,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(35000),
  })
  if (!r.ok) throw Error('Fixture preparation failed: ' + r.status)
  return r.json()
}
await request(`/platform/auth/${fixture.ref}/config`, 'PATCH', {
  PASSKEY_ENABLED: true,
  WEBAUTHN_RP_ID: 'localhost',
  WEBAUTHN_RP_DISPLAY_NAME: 'Openstead verification',
  WEBAUTHN_RP_ORIGINS: 'http://localhost:8082',
})
const keys = await request(`/v1/projects/${fixture.ref}/api-keys?reveal=true`)
const email = 'passkey-manual-' + randomBytes(5).toString('hex') + '@example.test',
  password = 'Disposable-42!' + randomBytes(24).toString('base64url')
await request(`/platform/auth/${fixture.ref}/users`, 'POST', {
  email,
  password,
  email_confirm: true,
})
const path = fileURLToPath(
  new URL('../../studio/tests/manual/passkey-session.local.json', import.meta.url)
)
await writeFile(
  path,
  JSON.stringify({
    endpoint: `http://localhost:8083/project/${fixture.ref}/auth/v1`,
    anon: keys.find((key: { name: string }) => key.name === 'anon').api_key,
    email,
    password,
  }),
  { mode: 0o600 }
)
console.log('Prepared disposable passkey test: http://localhost:8082/__openstead-passkey-check')
