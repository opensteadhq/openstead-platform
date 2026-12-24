import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { authLogStore, closeAuthLogStores, type AuthLogRow } from './project-auth-log-store.ts'
import { parseAuthLog } from './project-auth-log-format.ts'

const active = new Map<string, { child: ChildProcess; done: Promise<void>; container: string }>()
const failures = new Map<string, string>()
let stopping = false
export function authLogCollectionFailure(ref: string) {
  return failures.get(ref)
}
async function source(ref: string, name: string, context: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  if (!new RegExp(`^openstead-project-${ref}-auth(?:-previous)?$`).test(name))
    throw Error('Invalid Auth log source')
  const result = await promisify(execFile)(
    'docker',
    ['--context', context, 'inspect', '--format', '{{.Id}}', name],
    { timeout: 5000, maxBuffer: 4096 }
  )
  return z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .parse(result.stdout.trim())
}
async function stream(ref: string, container: string, context: string, follow: boolean) {
  const store = authLogStore(ref),
    cursor = store.cursor(container)
  const args = [
    '--context',
    context,
    'logs',
    '--timestamps',
    '--since',
    cursor || new Date(Date.now() - 7 * 86400000).toISOString(),
  ]
  if (follow) args.push('--follow')
  args.push(container)
  const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] })
  child.once('spawn', () => failures.delete(ref))
  const batch: { timestamp: string; row: AuthLogRow }[] = []
  let failure: Error | undefined
  const flush = () => {
    if (!batch.length) return
    try {
      store.ingest(container, batch)
      batch.length = 0
      failures.delete(ref)
    } catch (error) {
      failure = error instanceof Error ? error : Error('Log storage failed')
      failures.set(ref, 'Auth logs could not be persisted.')
      child.kill()
    }
  }
  const readers = [child.stdout!, child.stderr!].map((input) => {
    const reader = createInterface({ input, crlfDelay: Infinity })
    reader.on('line', (line) => {
      const space = line.indexOf(' '),
        timestamp = line.slice(0, space),
        body = line.slice(space + 1)
      if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(timestamp)) return
      const row = parseAuthLog(body)
      if (!row) return
      row.id = createHash('sha256')
        .update(container + '\0' + line)
        .digest('hex')
      batch.push({ timestamp, row })
      if (batch.length >= 200) flush()
    })
    return reader
  })
  const timer = setInterval(flush, 200)
  timer.unref()
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', (error) => {
      failure = error
    })
    child.once('close', (code) => {
      clearInterval(timer)
      readers.forEach((reader) => reader.close())
      flush()
      if (failure || code !== 0) {
        failures.set(ref, 'Auth log ingestion was interrupted and will retry.')
        reject(failure ?? Error('Auth log source closed'))
      } else resolve()
    })
  })
  if (follow) {
    active.set(ref, { child, done, container })
    void done
      .catch(() => {})
      .finally(() => {
        if (active.get(ref)?.child === child) active.delete(ref)
      })
  }
  return { child, done }
}
export async function drainAuthLogs(ref: string, name: string, context: string) {
  const container = await source(ref, name, context)
  const { child, done } = await stream(ref, container, context, false)
  const timer = setTimeout(() => child.kill(), 20000)
  try {
    await done
  } finally {
    clearTimeout(timer)
  }
}
export async function reconcileAuthLogCollectors(
  projects: { ref: string; status: string; auth_port?: number | null }[],
  context: string
) {
  if (stopping) return
  for (const project of projects) {
    if (project.status !== 'ACTIVE_HEALTHY' || !project.auth_port) {
      active.get(project.ref)?.child.kill()
      continue
    }
    try {
      const container = await source(project.ref, `openstead-project-${project.ref}-auth`, context)
      const current = active.get(project.ref)
      if (current?.container === container) continue
      if (current) {
        current.child.kill()
        await current.done.catch(() => {})
      }
      await stream(project.ref, container, context, true)
      authLogStore(project.ref).retention()
    } catch {
      failures.set(project.ref, 'Auth log collection is unavailable and will retry.')
    }
  }
  const refs = new Set(projects.map((p) => p.ref))
  for (const [ref, worker] of active) if (!refs.has(ref)) worker.child.kill()
}
export async function stopAuthLogCollectors() {
  stopping = true
  const workers = [...active.values()]
  for (const worker of workers) worker.child.kill()
  await Promise.allSettled(workers.map((worker) => worker.done))
  closeAuthLogStores()
}

export async function stopAuthLogCollector(ref: string) {
  const worker = active.get(ref)
  if (worker) {
    worker.child.kill()
    await worker.done.catch(() => {})
    active.delete(ref)
  }
}
