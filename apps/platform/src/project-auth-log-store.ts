import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, chmodSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import { filterSchema, matchesAuthLog, type parseAuthLog } from './project-auth-log-format.ts'

const directory = resolve(
  process.env.OPENSTEAD_AUTH_LOG_DIR ||
    fileURLToPath(new URL('../.data/auth-logs', import.meta.url))
)
const stores = new Map<string, AuthLogStore>()
export type AuthLogRow = NonNullable<ReturnType<typeof parseAuthLog>>
export class AuthLogStore {
  readonly db: DatabaseSync
  private lastRetention = 0
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`pragma journal_mode=WAL; pragma synchronous=FULL; pragma busy_timeout=5000;
      create table if not exists logs(id text primary key, timestamp integer not null, row text not null);
      create index if not exists logs_time on logs(timestamp desc,id desc);
      create table if not exists cursors(container text primary key,timestamp text not null);`)
  }
  cursor(container: string) {
    return String(
      this.db.prepare('select timestamp from cursors where container=?').get(container)
        ?.timestamp ?? ''
    )
  }
  ingest(container: string, items: { timestamp: string; row: AuthLogRow }[]) {
    this.db.exec('begin immediate')
    try {
      const insert = this.db.prepare('insert or ignore into logs(id,timestamp,row) values(?,?,?)')
      for (const item of items)
        insert.run(item.row.id, item.row.timestamp, JSON.stringify(item.row))
      if (items.length)
        this.db
          .prepare(
            'insert into cursors values(?,?) on conflict(container) do update set timestamp=max(cursors.timestamp,excluded.timestamp)'
          )
          .run(container, items.at(-1)!.timestamp)
      this.db.exec('commit')
    } catch (error) {
      this.db.exec('rollback')
      throw error
    }
  }
  retention(now = Date.now()) {
    if (now - this.lastRetention < 60000) return
    this.lastRetention = now
    this.db.prepare('delete from logs where timestamp<?').run((now - 7 * 86400000) * 1000)
    this.db.exec('pragma wal_checkpoint(PASSIVE)')
  }
  query(q: {
    start: string
    end: string
    id?: string
    before?: string
    kind: string
    limit: number
    filters: z.infer<typeof filterSchema>
  }) {
    const query = this.db.prepare(
      'select row from logs where timestamp>=? and timestamp<? and (? is null or id=?) and (? is null or timestamp<? or (timestamp=? and id<?)) order by timestamp desc,id desc'
    )
    const rows: AuthLogRow[] = [],
      buckets = new Map<
        number,
        { timestamp: number; ok_count: number; error_count: number; warning_count: number }
      >()
    const unit = Date.parse(q.end) - Date.parse(q.start) > 12 * 3600000 ? 3600000 : 60000,
      started = Date.now()
    let count = 0
    for (const entry of query.iterate(
      Date.parse(q.start) * 1000,
      Date.parse(q.end) * 1000,
      q.id ?? null,
      q.id ?? null,
      q.before ?? null,
      q.before ? Number(q.before.split(':')[0]) : null,
      q.before ? Number(q.before.split(':')[0]) : null,
      q.before?.split(':')[1] ?? null
    )) {
      if (Date.now() - started > 5000)
        throw new HTTPException(422, {
          message: 'This log query exceeded its time limit. Narrow the time range or add a filter.',
        })
      const row = JSON.parse(String(entry.row)) as AuthLogRow
      if (!matchesAuthLog(row, q.filters)) continue
      count++
      if (q.kind === 'list') {
        rows.push(row)
        if (rows.length >= q.limit) break
      }
      if (q.kind === 'chart') {
        const timestamp = Math.floor(row.timestamp / 1000 / unit) * unit * 1000,
          value = buckets.get(timestamp) ?? {
            timestamp,
            ok_count: 0,
            error_count: 0,
            warning_count: 0,
          }
        const status = Number(row.status)
        if (status >= 500 || ['error', 'fatal'].includes(row.level)) value.error_count++
        else if (status >= 400 || row.level === 'warning') value.warning_count++
        else value.ok_count++
        buckets.set(timestamp, value)
      }
    }
    if (q.kind === 'count') return [{ count }]
    if (q.kind === 'chart') return [...buckets.values()].sort((a, b) => a.timestamp - b.timestamp)
    return rows
  }
  close() {
    this.db.close()
  }
}
export function authLogStore(ref: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  const cached = stores.get(ref)
  if (cached) return cached
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  const path = join(directory, ref + '.sqlite'),
    store = new AuthLogStore(path)
  for (const suffix of ['', '-wal', '-shm'])
    if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600)
  stores.set(ref, store)
  return store
}
export function reportAuthSource(ref: string, start: number, end: number) {
  if (!existsSync(join(directory, ref + '.sqlite')))
    throw new HTTPException(503, { message: 'Auth log collection is initializing. Try refreshing shortly.' })
  authLogStore(ref)
  return { path: join(directory, ref + '.sqlite'), start, end }
}
export function readDurableAuthLogs(ref: string, q: Parameters<AuthLogStore['query']>[0]) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  if (!existsSync(join(directory, ref + '.sqlite')))
    throw new HTTPException(503, {
      message: 'Auth log collection is initializing. Try refreshing shortly.',
    })
  return authLogStore(ref).query(q)
}
export function purgeAuthLogStore(ref: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  stores.get(ref)?.close()
  stores.delete(ref)
  for (const suffix of ['.sqlite', '.sqlite-wal', '.sqlite-shm'])
    rmSync(join(directory, ref + suffix), { force: true })
}
export function closeAuthLogStores() {
  for (const store of stores.values()) store.close()
  stores.clear()
}

export function pruneAuthLogStores() {
  if (!existsSync(directory)) return
  for (const file of readdirSync(directory)) {
    if (/^[a-f0-9]{20}\.sqlite$/.test(file)) authLogStore(file.slice(0, 20)).retention()
  }
}
