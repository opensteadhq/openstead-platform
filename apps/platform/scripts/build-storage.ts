import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  STORAGE_IMAGE,
  STORAGE_REVISION,
  STORAGE_SOURCE,
  validateStorageImage,
} from '../src/project-storage-source.ts'

const exec = promisify(execFile)
const context = process.env.OPENSTEAD_DOCKER_CONTEXT ?? 'default'
if (!/^[a-zA-Z0-9_-]+$/.test(context)) throw Error('Invalid Docker context.')
const directory = await mkdtemp(join(tmpdir(), 'openstead-storage-build-'))
async function run(command: string, args: string[], timeout = 120000) {
  return (await exec(command, args, { timeout, maxBuffer: 16 * 1024 * 1024 })).stdout.trim()
}
try {
  await run('git', ['init', '--quiet', directory])
  await run('git', ['-C', directory, 'remote', 'add', 'origin', STORAGE_SOURCE + '.git'])
  await run('git', ['-C', directory, 'fetch', '--depth=1', 'origin', STORAGE_REVISION])
  await run('git', ['-C', directory, 'checkout', '--detach', 'FETCH_HEAD'])
  if ((await run('git', ['-C', directory, 'rev-parse', 'HEAD'])) !== STORAGE_REVISION)
    throw Error('Storage source revision mismatch.')
  console.log(`Building ${STORAGE_IMAGE} from ${STORAGE_SOURCE}@${STORAGE_REVISION}`)
  await run(
    'docker',
    [
      '--context',
      context,
      'build',
      '--build-arg',
      `VERSION=openstead-${STORAGE_REVISION}`,
      '--build-arg',
      `VCS_REF=${STORAGE_REVISION}`,
      '-t',
      STORAGE_IMAGE,
      directory,
    ],
    1800000
  )
  const image = JSON.parse(
    await run('docker', ['--context', context, 'image', 'inspect', STORAGE_IMAGE])
  )
  console.log(`Verified Openstead Storage image ${validateStorageImage(image)}`)
} finally {
  await rm(directory, { recursive: true, force: true })
}
