import { createHash } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import postgres from 'postgres'
import { HTTPException } from 'hono/http-exception'
import { docker, openRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'

export const BRANCH_DIFF_IMAGE =
  'supabase/migra@sha256:56fad6eaa05c408c8db8bd9cb042e12c818c74eb8a82bd57f13fa2a5ac2feb25'
export function normalizeBranchDump(dump: string) {
  const opening = '\\restrict OpensteadBranchSnapshot\n'
  const closing = '\\unrestrict OpensteadBranchSnapshot'
  let result = dump.replace(opening, '')
  const end = result.lastIndexOf(closing)
  if (end !== -1) result = result.slice(0, end) + result.slice(end + closing.length)
  return result.replace('\nCREATE SCHEMA public;\n', '\nCREATE SCHEMA IF NOT EXISTS public;\n')
}
export function branchDatabase(p: RuntimeProject) {
  if (!p.db_port || !p.runtime_secrets)
    throw new HTTPException(409, { message: 'The database is not ready.' })
  return postgres({
    host: '127.0.0.1',
    port: p.db_port,
    username: 'postgres',
    password: openRuntimeSecrets(p.runtime_secrets).password,
    database: 'postgres',
    max: 1,
    connect_timeout: 5,
    connection: { statement_timeout: 30000, lock_timeout: 5000 },
  })
}
const managedSchemas = new Set([
  'unexposed',
  'auth',
  'storage',
  'realtime',
  'extensions',
  'vault',
  'supabase_migrations',
  'supabase_functions',
  'graphql',
  'graphql_public',
  'net',
  'cron',
  'pgmq',
  'pgmq_public',
  'openstead_internal',
  'pgsodium',
  'pgsodium_masks',
])
export async function branchSchemas(p: RuntimeProject) {
  const db = branchDatabase(p)
  try {
    const rows = await db<
      { name: string }[]
    >`select nspname as name from pg_namespace where nspname not like 'pg_%' and nspname<>'information_schema' order by nspname`
    return rows
      .map((r) => r.name)
      .filter(
        (n) => !managedSchemas.has(n) && !n.startsWith('openstead_') && !n.startsWith('storage_')
      )
  } finally {
    await db.end()
  }
}
export async function branchSnapshot(p: RuntimeProject, withData = false, history = false) {
  const schemas = await branchSchemas(p)
  if (history) {
    const db = branchDatabase(p)
    try {
      const [r] =
        await db`select to_regclass('supabase_migrations.schema_migrations') is not null as present`
      if (r.present) schemas.push('supabase_migrations')
    } finally {
      await db.end()
    }
  }
  const dump = await docker([
    'exec',
    `openstead-project-${p.ref}-db`,
    'pg_dump',
    '-U',
    'postgres',
    '-d',
    'postgres',
    '--no-owner',
    '--no-privileges',
    '--inserts',
    '--restrict-key=OpensteadBranchSnapshot',
    ...schemas.map((s) => '--schema=' + '"' + s.replaceAll('"', '""') + '"'),
    ...(withData ? [] : ['--schema-only']),
  ])
  let result = normalizeBranchDump(dump)
  if (history && !withData && schemas.includes('supabase_migrations')) {
    const ledger = await docker([
      'exec',
      `openstead-project-${p.ref}-db`,
      'pg_dump',
      '-U',
      'postgres',
      '-d',
      'postgres',
      '--data-only',
      '--table=supabase_migrations.schema_migrations',
      '--inserts',
      '--no-owner',
      '--no-privileges',
      '--restrict-key=OpensteadBranchSnapshot',
    ])
    result += '\n' + normalizeBranchDump(ledger)
  }
  return result
}
export function branchFingerprint(snapshot: string) {
  return createHash('sha256').update(snapshot).digest('hex')
}
export async function branchDiff(from: RuntimeProject, to: RuntimeProject) {
  const schemas = [...new Set([...(await branchSchemas(from)), ...(await branchSchemas(to))])]
  const dir = await mkdtemp(join(tmpdir(), 'openstead-branch-diff-'))
  try {
    const connection = (p: RuntimeProject) => ({
      host: process.env.NODE_ENV === 'production' ? '127.0.0.1' : 'host.docker.internal',
      port: p.db_port,
      user: 'postgres',
      password: openRuntimeSecrets(p.runtime_secrets!).password,
      dbname: 'postgres',
      connect_timeout: 5,
      options: '-c statement_timeout=20000 -c default_transaction_read_only=on',
    })
    await writeFile(
      join(dir, 'connections.json'),
      JSON.stringify({ from: connection(from), to: connection(to), schemas }),
      { mode: 0o600 }
    )
    // Credentials enter through a private temporary mount, never command arguments or logs.
    return await docker([
      'run',
      '--rm',
      ...(process.env.NODE_ENV === 'production'
        ? ['--network', 'host', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges']
        : []),
      '--memory',
      '256m',
      '--cpus',
      '0.5',
      '--read-only',
      '--mount',
      `type=bind,src=${dir},dst=/run/branch,readonly`,
      '--entrypoint',
      'python',
      BRANCH_DIFF_IMAGE,
      '-c',
      `import json
from sqlalchemy import create_engine
from schemainspect import get_inspector
from migra import Migration
c=json.load(open('/run/branch/connections.json'))
a=create_engine('postgresql://',connect_args=c['from']).connect()
b=create_engine('postgresql://',connect_args=c['to']).connect()
x,y=get_inspector(a),get_inspector(b)
for i in (x,y):
 for s in list(i.schemas):
  if s not in c['schemas']: i.exclude_schema(s)
m=Migration(x,y,ignore_extension_versions=True)
m.set_safety(False)
m.add_all_changes()
print(m.sql)
`,
    ])
  } catch {
    throw new HTTPException(503, {
      message:
        'Schema comparison failed. Check that the branch comparison image is installed and both databases are ready.',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
