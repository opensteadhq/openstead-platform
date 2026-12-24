import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, chmodSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'

const directory = resolve(process.env.OPENSTEAD_EDGE_LOG_DIR ?? '.data/edge-logs')
const stores = new Map<string, EdgeEventStore>()
export const nativeEdgeEvent = z.object({
  timestamp: z.string().datetime(),
  event_type: z.enum(['Boot', 'BootFailure', 'UncaughtException', 'Shutdown', 'Log']),
  event: z.object({
    msg: z.string().optional(),
    level: z.string().optional(),
    exception: z.string().optional(),
    reason: z.string().optional(),
    boot_time: z.number().optional(),
    cpu_time_used: z.number().nonnegative().optional(),
    memory_used: z
      .object({
        total: z.number().nonnegative(),
        heap: z.number().nonnegative(),
        external: z.number().nonnegative(),
      })
      .optional(),
  }),
  metadata: z.object({
    execution_id: z.string().uuid().nullable().optional(),
    service_path: z.literal('/functions/source'),
  }),
})
export type NativeEdgeEvent = z.infer<typeof nativeEdgeEvent>
export class EdgeEventStore {
  readonly db: DatabaseSync
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`pragma journal_mode=WAL; pragma synchronous=FULL; pragma busy_timeout=5000;
      create table if not exists events(id text primary key,function_id text not null,deployment_id text not null,timestamp integer not null,kind text not null,level text not null,message text not null,execution_id text,cpu real,memory real,heap real,external real);
      create index if not exists event_function_time on events(function_id,timestamp);
      create table if not exists cursors(container text primary key,timestamp text not null);`)
  }
  cursor(container: string) {
    return String(
      this.db.prepare('select timestamp from cursors where container=?').get(container)
        ?.timestamp ?? ''
    )
  }
  ingest(
    container: string,
    functionId: string,
    deploymentId: string,
    items: { id: string; cursor: string; event: NativeEdgeEvent }[]
  ) {
    this.db.exec('begin immediate')
    try {
      for (const { id, cursor, event: e } of items) {
        const level =
          e.event_type === 'UncaughtException' || e.event_type === 'BootFailure'
            ? 'error'
            : (e.event.level ?? 'info')
                .toLowerCase()
                .replace('warn', 'warning')
                .replace('warninging', 'warning')
        this.db
          .prepare('insert or ignore into events values(?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(
            id,
            functionId,
            deploymentId,
            Date.parse(e.timestamp),
            e.event_type,
            level,
            (e.event.msg ?? e.event.exception ?? e.event.reason ?? e.event_type).slice(0, 65536),
            e.metadata.execution_id ?? null,
            e.event.cpu_time_used ?? null,
            e.event.memory_used?.total ?? null,
            e.event.memory_used?.heap ?? null,
            e.event.memory_used?.external ?? null
          )
        this.db
          .prepare(
            'insert into cursors values(?,?) on conflict(container) do update set timestamp=max(cursors.timestamp,excluded.timestamp)'
          )
          .run(container, cursor)
      }
      this.db.prepare('delete from events where timestamp<?').run(Date.now() - 7 * 86400000)
      this.db.exec('commit')
    } catch (error) {
      this.db.exec('rollback')
      throw error
    }
  }
  close() {
    this.db.close()
  }
}
export function edgeEventStore(ref: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  let store = stores.get(ref)
  if (!store) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const path = resolve(directory, ref + '-events.sqlite')
    store = new EdgeEventStore(path)
    chmodSync(path, 0o600)
    stores.set(ref, store)
  }
  return store
}
export function closeEdgeEventStores() {
  for (const store of stores.values()) store.close()
  stores.clear()
}
