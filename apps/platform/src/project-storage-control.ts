import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { docker } from './project-runtime.ts'

export async function ensureStorageControl(
  base: string,
  password: string,
  temp: string,
  names: readonly string[]
) {
  const name = base + '-storage-control',
    volume = name + '-data'
  await docker(['volume', 'create', volume])
  if (!names.includes(name)) {
    const file = join(temp, 'control.env')
    await writeFile(
      file,
      `POSTGRES_USER=storage_control\nPOSTGRES_DB=storage_control\nPOSTGRES_PASSWORD=${password}\nPOSTGRES_HOST_AUTH_METHOD=scram-sha-256\n`,
      { mode: 0o600 }
    )
    await docker([
      'run',
      '-d',
      '--name',
      name,
      '--label',
      `openstead.project=${base.slice('openstead-project-'.length)}`,
      '--network',
      base,
      '--restart',
      'unless-stopped',
      '--memory',
      '128m',
      '--cpus',
      '0.25',
      '--pids-limit',
      '128',
      '--security-opt',
      'no-new-privileges',
      '--log-opt',
      'max-size=10m',
      '--log-opt',
      'max-file=3',
      '--env-file',
      file,
      '-v',
      `${volume}:/var/lib/postgresql/data`,
      'postgres:17-alpine',
      '-c',
      'shared_buffers=16MB',
      '-c',
      'max_connections=20',
    ])
  } else await docker(['start', name])
  for (let i = 0; i < 40; i++) {
    try {
      await docker(['exec', name, 'pg_isready', '-U', 'storage_control', '-d', 'storage_control'])
      return `postgres://storage_control:${encodeURIComponent(password)}@${name}:5432/storage_control`
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw Error('Storage control database did not become ready.')
}
