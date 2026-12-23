import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { runtimeSettings } from '../src/project-runtime.ts'
import { UPGRADE_IMAGE } from '../src/project-upgrade-catalog.ts'
const exec = promisify(execFile)
if (runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER !== 'docker')
  throw Error('Enable the development Docker adapter before preparing its upgrade images.')
const docker = (args: string[]) =>
  exec('docker', ['--context', runtimeSettings.OPENSTEAD_DOCKER_CONTEXT, ...args], {
    timeout: 300000,
    maxBuffer: 1024 * 1024,
  })
await docker(['pull', UPGRADE_IMAGE])
await docker([
  'build',
  '--build-arg',
  'POSTGRES_BASE=' + UPGRADE_IMAGE,
  '-t',
  'openstead-local-block-postgres:18',
  fileURLToPath(new URL('../runtime/block-disk', import.meta.url)),
])
console.log('PostgreSQL 18 upgrade images are ready for the development runtime.')
