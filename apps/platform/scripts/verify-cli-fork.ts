import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sql } from '../src/database.ts'
import { tokenHash } from '../src/security.ts'
const exec = promisify(execFile),
  fork = resolve(process.argv[2]),
  bun = resolve(process.argv[3])
const fixture = JSON.parse(readFileSync('/tmp/openstead-f056-browser.json', 'utf8'))
const [u] = await sql`select id from auth.users where email=${fixture.email}`
const id = randomUUID(),
  token = 'openstead_cli_' + randomBytes(32).toString('base64url')
try {
  await sql`insert into openstead.access_tokens(id,user_id,name,token_hash,expires_at) values(${id},${u.id},'Disposable CLI fork verification',${tokenHash(token)},now()+interval '5 minutes')`
  for (const group of ['orgs', 'projects']) {
    const { stdout } = await exec(
      bun,
      [
        resolve(fork, 'apps/cli/src/main.ts'),
        group,
        'list',
        '--profile',
        resolve('runtime/openstead-local.profile.yaml'),
        '--output',
        'json',
      ],
      {
        cwd: fork,
        env: {
          ...process.env,
          SUPABASE_ACCESS_TOKEN: token,
          SUPABASE_TELEMETRY_DISABLED: '1',
          DO_NOT_TRACK: '1',
        },
        timeout: 90000,
        maxBuffer: 4 * 1024 * 1024,
      }
    )
    const rows = JSON.parse(stdout)
    if (!Array.isArray(rows)) throw new Error('CLI did not receive a list.')
    console.log(group + ' discovery verified: ' + rows.length + ' records')
  }
} finally {
  await sql`delete from openstead.access_tokens where id=${id}`
  await sql.end()
}
