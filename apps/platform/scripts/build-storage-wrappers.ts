import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
const builds = [
  {
    repository: 'opensteadhq/wrappers',
    revision: '0ae0ae542f83c3a042bec81f1ebf9e0063ff0a6b',
    workflow: 'Openstead Postgres extensions',
    artifact: 'openstead-wrappers-pg17-arm64',
    directory: 'extensions',
    run: process.argv[2],
  },
  {
    repository: 'opensteadhq/vault',
    revision: '0d1f8c09f3371cfc7ce77fa35fe7f15c8ac2b1d4',
    workflow: 'Openstead Vault extension',
    artifact: 'openstead-vault-pg17-arm64',
    directory: 'vault',
    run: process.argv[3],
  },
]
for (const build of builds)
  if (!build.run?.match(/^\d+$/))
    throw Error('Supply the successful Wrappers and Vault workflow run IDs.')
const context = process.env.OPENSTEAD_DOCKER_CONTEXT ?? 'default'
if (!/^[a-zA-Z0-9_-]+$/.test(context)) throw Error('Invalid Docker context.')
const exec = promisify(execFile)
async function command(program: string, args: string[], timeout = 120000) {
  return (await exec(program, args, { timeout, maxBuffer: 32 * 1024 * 1024 })).stdout.trim()
}
const directory = await mkdtemp(join(tmpdir(), 'openstead-wrappers-'))
try {
  for (const build of builds) {
    const info = JSON.parse(
      await command('gh', [
        'run',
        'view',
        build.run!,
        '--repo',
        build.repository,
        '--json',
        'headSha,conclusion,workflowName',
      ])
    )
    if (
      info.headSha !== build.revision ||
      info.conclusion !== 'success' ||
      info.workflowName !== build.workflow
    )
      throw Error('The extension artifact must come from its pinned successful Openstead workflow.')
    const destination = join(directory, build.directory)
    await command(
      'gh',
      [
        'run',
        'download',
        build.run!,
        '--repo',
        build.repository,
        '--name',
        build.artifact,
        '--dir',
        destination,
      ],
      600000
    )
    if ((await readFile(join(destination, 'SOURCE_REVISION'), 'utf8')).trim() !== build.revision)
      throw Error('Extension artifact source revision mismatch.')
  }
  const source = fileURLToPath(new URL('../runtime/postgres/', import.meta.url))
  for (const file of ['Dockerfile.wrappers', 'vault-getkey'])
    await cp(join(source, file), join(directory, file))
  await command(
    'docker',
    [
      '--context',
      context,
      'build',
      '-f',
      join(directory, 'Dockerfile.wrappers'),
      '-t',
      'openstead/project-postgres:17-wrappers',
      directory,
    ],
    900000
  )
  console.log('Built pinned Openstead Wrappers and Vault for PostgreSQL 17 (arm64).')
} finally {
  await rm(directory, { recursive: true, force: true })
}
