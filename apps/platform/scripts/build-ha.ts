import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const revision = 'a0e8997bb91392bcfec0b7827f69628760e6281f'
const context = process.env.OPENSTEAD_DOCKER_CONTEXT ?? 'desktop-linux'
const platform = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const existing = process.env.OPENSTEAD_MULTIGRES_SOURCE
const source = existing ? resolve(existing) : await mkdtemp(join(tmpdir(), 'openstead-multigres-'))
async function run(command: string, args: string[], cwd: string) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' })
    const timer = setTimeout(
      () => {
        child.kill('SIGTERM')
        reject(Error('Runtime build deadline exceeded'))
      },
      15 * 60 * 1000
    )
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve() : reject(Error(`${command} exited with ${code}`))
    })
  })
}
try {
  if (existing) {
    const exec = promisify(execFile)
    const head = await exec('git', ['rev-parse', 'HEAD'], { cwd: source })
    const status = await exec('git', ['status', '--porcelain'], { cwd: source })
    if (head.stdout.trim() !== revision || status.stdout.trim())
      throw Error('Provide a clean checkout of the pinned Multigres revision')
  } else {
    await run('git', ['init', '--quiet'], source)
    await run(
      'git',
      ['remote', 'add', 'origin', 'https://github.com/multigres/multigres.git'],
      source
    )
    await run('git', ['fetch', '--depth=1', 'origin', revision], source)
    await run('git', ['checkout', '--detach', '--quiet', 'FETCH_HEAD'], source)
  }
  await run(
    'docker',
    [
      '--context',
      context,
      'build',
      '-f',
      'Dockerfile.cluster',
      '-t',
      'openstead-local-multigres:a0e8997',
      '--build-arg',
      `GIT_COMMIT=${revision}`,
      '.',
    ],
    source
  )
  await run(
    'docker',
    ['--context', context, 'build', '-t', 'openstead-local-ha:a0e8997', '.'],
    join(platform, 'runtime/high-availability')
  )
} finally {
  if (!existing) await rm(source, { recursive: true, force: true })
}
