import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PROJECT_ENGINES,
  engineImage,
  validateEngineImage,
  type ProjectEngine,
} from '../src/project-engine-source.ts'
const engine = process.argv[2]
if (engine !== 'edge' && engine !== 'realtime') throw Error('Choose realtime or edge.')
const entry = PROJECT_ENGINES[engine as ProjectEngine]
const context = process.env.OPENSTEAD_DOCKER_CONTEXT ?? 'default'
if (!/^[a-zA-Z0-9_-]+$/.test(context)) throw Error('Invalid Docker context.')
const exec = promisify(execFile)
const directory = await mkdtemp(join(tmpdir(), `openstead-${engine}-build-`))
async function run(command: string, args: string[], timeout = 120000) {
  return (await exec(command, args, { timeout, maxBuffer: 64 * 1024 * 1024 })).stdout.trim()
}
try {
  await run('git', ['init', '--quiet', directory])
  await run('git', ['-C', directory, 'remote', 'add', 'origin', entry.source + '.git'])
  await run('git', ['-C', directory, 'fetch', '--depth=1', 'origin', entry.revision])
  await run('git', ['-C', directory, 'checkout', '--detach', 'FETCH_HEAD'])
  if ((await run('git', ['-C', directory, 'rev-parse', 'HEAD'])) !== entry.revision)
    throw Error('Source revision mismatch.')
  console.log(`Building ${engineImage(engine)} from ${entry.source}@${entry.revision}`)
  await run(
    'docker',
    [
      '--context',
      context,
      'build',
      ...(entry.target ? ['--target', entry.target] : []),
      '--build-arg',
      `VCS_REF=${entry.revision}`,
      '--build-arg',
      `GIT_V_TAG=openstead-${entry.revision}`,
      '--build-arg',
      'CARGO_BUILD_JOBS=2',
      '-t',
      engineImage(engine),
      directory,
    ],
    5400000
  )
  const image = JSON.parse(
    await run('docker', ['--context', context, 'image', 'inspect', engineImage(engine)])
  )
  console.log(`Verified ${validateEngineImage(engine, image)}`)
} finally {
  await rm(directory, { recursive: true, force: true })
}
