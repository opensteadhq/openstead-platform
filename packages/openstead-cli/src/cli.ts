#!/usr/bin/env node
import { mkdir, readFile, writeFile, readdir, realpath } from 'node:fs/promises'
import { resolve, join, sep } from 'node:path'
import { accessToken, hostedApi, login } from './login.js'
import { runFunctionCommand } from './functions.js'

const args = process.argv.slice(2)
const help =
  'Openstead CLI\n\nopenstead login [--no-browser]\nopenstead init\nopenstead link --project-ref REF [--api-url URL]\nopenstead migration new NAME\nopenstead migration list\nopenstead db push [--dry-run]\nopenstead functions new NAME\nopenstead functions deploy NAME\nopenstead functions download NAME\nopenstead functions delete NAME\nopenstead secrets list\nopenstead secrets set NAME=VALUE [NAME=VALUE...]\nopenstead secrets unset NAME [NAME...]\n\nSign in with openstead login, or set OPENSTEAD_ACCESS_TOKEN for automation. Function files live in openstead/functions/.'
const directory = resolve('openstead'),
  configFile = join(directory, 'config.json'),
  migrations = join(directory, 'migrations')
function option(name: string) {
  const i = args.indexOf(name)
  if (i < 0) return undefined
  const v = args[i + 1]
  if (!v || v.startsWith('--')) throw Error('Provide a value for ' + name)
  return v
}
function apiUrl(input: string) {
  const url = new URL(input)
  if (url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname))
    throw Error('Use an API origin without credentials or a path.')
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  )
    throw Error('Use HTTPS, or HTTP on localhost.')
  return url.origin
}
async function config() {
  const value = JSON.parse(await readFile(configFile, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') throw Error('Run openstead link --project-ref YOUR_PROJECT_REF in this directory first.')
    throw error
  }))
  if (
    typeof value.projectRef !== 'string' ||
    !/^[a-f0-9]{20}$/.test(value.projectRef) ||
    typeof value.apiUrl !== 'string'
  )
    throw Error('Run openstead link again.')
  const origin = apiUrl(value.apiUrl)
  if (origin !== apiUrl(process.env.OPENSTEAD_API_URL ?? hostedApi))
    throw Error('Set OPENSTEAD_API_URL to the linked API origin before continuing.')
  return { projectRef: value.projectRef as string, apiUrl: origin }
}
async function call(
  c: { projectRef: string; apiUrl: string },
  suffix = '',
  query?: string,
  name?: string,
  version?: string
) {
  const token = await accessToken(c.apiUrl)
  const r = await fetch(
    c.apiUrl + '/v1/projects/' + c.projectRef + '/database/migrations' + suffix,
    {
      method: query === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        ...(version ? { 'X-Openstead-Migration-Version': version } : {}),
      },
      body: query === undefined ? undefined : JSON.stringify({ query, name }),
      redirect: 'error',
      signal: AbortSignal.timeout(35000),
    }
  )
  const data: unknown = await r.json()
  if (!r.ok)
    throw Error(
      data && typeof data === 'object' && 'message' in data && typeof data.message === 'string'
        ? data.message
        : 'Openstead could not complete the migration operation.'
    )
  return data
}
function history(data: unknown): { version: string; name?: string }[] {
  if (
    !Array.isArray(data) ||
    data.some(
      (row) =>
        !row ||
        typeof row.version !== 'string' ||
        (row.name !== undefined && typeof row.name !== 'string')
    )
  )
    throw Error('The API returned invalid migration history.')
  return data
}
async function files() {
  const names = (await readdir(migrations)).filter((n) => n.endsWith('.sql')).sort()
  const versions = new Set<string>()
  const result = []
  for (const file of names) {
    const match = /^(\d{14})_([a-zA-Z0-9_-]+)\.sql$/.exec(file)
    if (!match) throw Error('Use YYYYMMDDHHmmss_name.sql migration filenames: ' + file)
    if (versions.has(match[1])) throw Error('Duplicate migration version: ' + match[1])
    versions.add(match[1])
    const path = await realpath(join(migrations, file))
    if (!path.startsWith((await realpath(migrations)) + sep))
      throw Error('Migration files must stay inside openstead/migrations.')
    const query = (await readFile(path, 'utf8')).replace(/^\uFEFF/, '').replaceAll('\r\n', '\n')
    if (!query.trim()) throw Error('Add SQL to ' + file)
    if (Buffer.byteLength(query) > 950000) throw Error('Split this large migration: ' + file)
    result.push({ version: match[1], name: match[2], query })
  }
  return result
}
async function main() {
  if (args.length === 0 || args.includes('--help')) {
    console.log(help)
    return
  }
  if (args[0] === 'login' && (args.length === 1 || (args.length === 2 && args[1] === '--no-browser'))) {
    await login(args.length === 1)
    return
  }
  const command = args.slice(0, 2).join(' ')
  if (args[0] === 'init' && args.length === 1) {
    await mkdir(migrations, { recursive: true })
    console.log('Created openstead/migrations.')
    return
  }
  if (args[0] === 'link') {
    if (
      args.some(
        (v, i) =>
          i > 0 &&
          !['--project-ref', '--api-url'].includes(v) &&
          !['--project-ref', '--api-url'].includes(args[i - 1])
      )
    )
      throw Error('Use openstead link --project-ref REF [--api-url URL].')
    const projectRef = option('--project-ref')
    if (!projectRef || !/^[a-f0-9]{20}$/.test(projectRef))
      throw Error('Provide a valid project reference.')
    const c = {
      projectRef,
      apiUrl: apiUrl(option('--api-url') ?? process.env.OPENSTEAD_API_URL ?? hostedApi),
    }
    await call(c)
    await mkdir(migrations, { recursive: true })
    await writeFile(configFile, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 })
    console.log('Linked Openstead project ' + projectRef + '.')
    return
  }
  if (await runFunctionCommand(args, config)) return
  if (command === 'migration new') {
    const name = args[2]
    if (args.length !== 3 || !name || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(name))
      throw Error('Use openstead migration new NAME with letters, numbers, underscores or hyphens.')
    await mkdir(migrations, { recursive: true })
    const existing = await readdir(migrations)
    let time = Date.now(),
      version = ''
    do {
      version = new Date(time).toISOString().replace(/\D/g, '').slice(0, 14)
      time += 1000
    } while (existing.some((f) => f.startsWith(version + '_')))
    const file = join(migrations, version + '_' + name + '.sql')
    await writeFile(file, '-- Add your migration SQL here.\n', { flag: 'wx' })
    console.log('Created openstead/migrations/' + version + '_' + name + '.sql')
    return
  }
  if (command === 'migration list' && args.length === 2) {
    const c = await config(),
      remote = history(await call(c)),
      local = await files()
    const all = [
      ...new Set([...remote.map((r) => r.version), ...local.map((r) => r.version)]),
    ].sort()
    console.log('VERSION          LOCAL  REMOTE  NAME')
    for (const v of all)
      console.log(
        [
          v,
          local.some((r) => r.version === v) ? 'yes' : 'no',
          remote.some((r) => r.version === v) ? 'yes' : 'no',
          local.find((r) => r.version === v)?.name ??
            remote.find((r) => r.version === v)?.name ??
            '',
        ].join('\t')
      )
    if (!all.length) console.log('No migrations yet.')
    return
  }
  if (
    command === 'db push' &&
    (args.length === 2 || (args.length === 3 && args[2] === '--dry-run'))
  ) {
    const c = await config(),
      remote = history(await call(c)),
      local = await files()
    for (const row of remote) {
      const match = local.find((f) => f.version === row.version)
      if (!match)
        throw Error(
          'Remote migration ' +
            row.version +
            ' is missing locally. Restore its original file before pushing.'
        )
      const detail = await call(c, '/' + row.version)
      if (
        !detail ||
        typeof detail !== 'object' ||
        !('statements' in detail) ||
        !Array.isArray(detail.statements) ||
        detail.statements.length !== 1 ||
        typeof detail.statements[0] !== 'string'
      )
        throw Error(
          'Cannot verify the original SQL for migration ' +
            row.version +
            '. Review the remote history before pushing.'
        )
      if (detail.statements[0].replaceAll('\r\n', '\n') !== match.query)
        throw Error(
          'Applied migration ' +
            row.version +
            ' was changed. Restore the original file and create a new migration.'
        )
    }
    const pending = local.filter((f) => !remote.some((r) => r.version === f.version))
    if (
      remote.length &&
      pending.some(
        (f) =>
          f.version <
          [...remote]
            .map((r) => r.version)
            .sort()
            .at(-1)!
      )
    )
      throw Error('A pending migration precedes remote history. Create a newer migration.')
    if (!pending.length) {
      console.log('Database is up to date.')
      return
    }
    for (const m of pending) {
      console.log(
        (args.includes('--dry-run') ? 'Would apply ' : 'Applying ') +
          m.version +
          '_' +
          m.name +
          '.sql'
      )
      if (!args.includes('--dry-run')) await call(c, '', m.query, m.name, m.version)
    }
    console.log(
      args.includes('--dry-run') ? 'Dry run complete. No changes were made.' : 'Migrations applied.'
    )
    return
  }
  throw Error('Unknown command. Run openstead --help.')
}
main().catch((error) => {
  const message = error instanceof Error ? error.message : 'Openstead command failed.'
  console.error(message)
  if (/MFA verification|multi-factor authentication/i.test(message))
    console.error('Run openstead login and authorize from an MFA-verified dashboard session, then retry.')
  process.exitCode = 1
})
