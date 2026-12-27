import { runtimeProjectScope } from './runtime-project-scope.ts'
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { sql } from './database.ts'
import {
  edgeEventStore,
  nativeEdgeEvent,
  closeEdgeEventStores,
  type NativeEdgeEvent,
} from './project-edge-event-store.ts'
const workers = new Map<string, { child: ChildProcess; done: Promise<void> }>()
const failures = new Map<string, string>()
let stopping = false
export function edgeLogCollectionFailed(ref: string) {
  return [...failures.values()].includes(ref)
}
async function collect(
  ref: string,
  functionId: string,
  deploymentId: string,
  context: string,
  follow: boolean
) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  z.string().uuid().parse(deploymentId)
  const name = `openstead-project-${ref}-edge-${deploymentId}`
  const { stdout } = await promisify(execFile)(
    'docker',
    ['--context', context, 'inspect', '--format', '{{.Id}}', name],
    { timeout: 5000, maxBuffer: 4096 }
  )
  const container = z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .parse(stdout.trim())
  const store = edgeEventStore(ref)
  const child = spawn(
    'docker',
    [
      '--context',
      context,
      'logs',
      '--timestamps',
      '--since',
      store.cursor(container) || new Date(Date.now() - 7 * 86400000).toISOString(),
      ...(follow ? ['--follow'] : []),
      container,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let batch: { id: string; cursor: string; event: NativeEdgeEvent }[] = []
  let failure: unknown
  const flush = () => {
    if (!batch.length) return
    try {
      store.ingest(container, functionId, deploymentId, batch)
      batch = []
      failures.delete(deploymentId)
    } catch (error) {
      failure = error
      failures.set(deploymentId, ref)
      child.kill()
    }
  }
  const readers = [child.stdout!, child.stderr!].map((input) => {
    const reader = createInterface({ input, crlfDelay: Infinity })
    reader.on('line', (line) => {
      const split = line.indexOf(' '),
        cursor = line.slice(0, split),
        body = line.slice(split + 1)
      if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(cursor) || !body.startsWith('OPENSTEAD_EVENT ')) return
      try {
        const parsed = nativeEdgeEvent.safeParse(JSON.parse(body.slice('OPENSTEAD_EVENT '.length)))
        if (!parsed.success) return
        batch.push({
          id: createHash('sha256')
            .update(container + '\0' + line)
            .digest('hex'),
          cursor,
          event: parsed.data,
        })
        if (batch.length >= 100) flush()
      } catch {}
    })
    return reader
  })
  const timer = setInterval(flush, 100)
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
        failures.set(deploymentId, ref)
        reject(failure ?? Error('Edge log collection interrupted'))
      } else resolve()
    })
  })
  if (follow) {
    workers.set(deploymentId, { child, done })
    void done
      .catch(() => {})
      .finally(() => {
        if (workers.get(deploymentId)?.child === child) workers.delete(deploymentId)
      })
  }
  return { child, done }
}
export async function reconcileEdgeLogCollectors(context: string) {
  if (stopping) return
  const deployments = await sql<
    { ref: string; id: string; function_id: string }[]
  >`select p.ref,d.id,d.function_id from openstead.edge_deployments d join openstead.edge_functions f on f.id=d.function_id join openstead.projects p on p.ref=f.project_ref where f.active_deployment=d.id and p.status='ACTIVE_HEALTHY' and ${runtimeProjectScope('p.ref')}`
  for (const d of deployments)
    if (!workers.has(d.id)) {
      try {
        await collect(d.ref, d.function_id, d.id, context, true)
        failures.delete(d.id)
      } catch {
        failures.set(d.id, d.ref)
      }
    }
  const active = new Set(deployments.map((d) => d.id))
  for (const [id, w] of workers)
    if (!active.has(id)) {
      w.child.kill()
      await w.done.catch(() => {})
      failures.delete(id)
    }
  for (const id of failures.keys()) if (!active.has(id)) failures.delete(id)
}
export async function drainEdgeLogs(ref: string, deploymentId: string, context: string) {
  const [d] = await sql<
    { function_id: string }[]
  >`select function_id from openstead.edge_deployments where id=${deploymentId} and function_id in(select id from openstead.edge_functions where project_ref=${ref})`
  if (!d) return
  const { child, done } = await collect(ref, d.function_id, deploymentId, context, false)
  const timer = setTimeout(() => child.kill(), 15000)
  try {
    await done
  } finally {
    clearTimeout(timer)
  }
}
export async function stopEdgeLogCollectors() {
  stopping = true
  for (const w of workers.values()) w.child.kill()
  await Promise.allSettled([...workers.values()].map((w) => w.done))
  closeEdgeEventStores()
}
