import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, chmodSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { z } from 'zod'
const stores = new Map<string, DatabaseSync>()
function store(ref: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  let db = stores.get(ref)
  if (!db) {
    const directory = resolve(process.env.OPENSTEAD_COMPUTE_LOG_DIR ?? '.data/compute-logs')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const path = resolve(directory, ref + '.sqlite')
    db = new DatabaseSync(path)
    chmodSync(path, 0o600)
    db.exec(
      `pragma journal_mode=WAL;pragma synchronous=FULL;create table if not exists logs(id text primary key,name text not null,timestamp integer not null,stream text not null,severity text not null,message text not null);create index if not exists compute_logs_time on logs(name,timestamp);create table if not exists cursors(container text primary key,timestamp text not null);`
    )
    stores.set(ref, db)
  }
  return db
}
export function computeLog(
  ref: string,
  name: string,
  stream: string,
  message: string,
  severity = 'INFO',
  id = randomUUID(),
  timestamp = Date.now()
) {
  const db = store(ref)
  db.prepare('insert or ignore into logs values(?,?,?,?,?,?)').run(
    id,
    name,
    timestamp,
    stream,
    severity,
    message.slice(0, 65536)
  )
  db.prepare('delete from logs where timestamp<?').run(Date.now() - 7 * 86400000)
}
export async function collectComputeOutput(
  ref: string,
  name: string,
  container: string,
  context: string,
  redactions: string[] = []
) {
  if (!/^openstead-compute-[a-f0-9]{20}-[a-f0-9-]{36}-\d+$/.test(container))
    throw Error('Invalid Compute log source')
  const db = store(ref),
    cursor = String(
      db.prepare('select timestamp from cursors where container=?').get(container)?.timestamp ??
        new Date(Date.now() - 7 * 86400000).toISOString()
    )
  const child = spawn(
    'docker',
    ['--context', context, 'logs', '--timestamps', '--since', cursor, container],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let batch: { id: string; timestamp: string; severity: string; message: string }[] = []
  let high = cursor,
    failure: unknown
  const flush = () => {
    if (!batch.length) return
    db.exec('begin immediate')
    try {
      for (const row of batch)
        db.prepare('insert or ignore into logs values(?,?,?,?,?,?)').run(
          row.id,
          name,
          Date.parse(row.timestamp),
          'output',
          row.severity,
          row.message
        )
      db.exec('commit')
      batch = []
    } catch (error) {
      db.exec('rollback')
      failure = error
      child.kill()
    }
  }
  const readers = (
    [
      [child.stdout!, 'INFO'],
      [child.stderr!, 'ERROR'],
    ] as const
  ).map(([input, severity]) => {
    const reader = createInterface({ input, crlfDelay: Infinity })
    reader.on('line', (line) => {
      const split = line.indexOf(' '),
        timestamp = line.slice(0, split)
      if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(timestamp)) return
      let message = line.slice(split + 1)
      for (const secret of redactions.filter((value) => value.length > 3))
        message = message.split(secret).join('[REDACTED]')
      batch.push({
        id: createHash('sha256')
          .update(container + '\0' + line)
          .digest('hex'),
        timestamp,
        severity,
        message: message.slice(0, 65536),
      })
      if (timestamp > high) high = timestamp
      if (batch.length >= 200) flush()
    })
    return reader
  })
  const timer = setTimeout(() => {
    failure = Error('Compute log collection timed out and will retry.')
    child.kill()
  }, 30000)
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', (error) => {
        failure = error
      })
      child.once('close', (code) => {
        flush()
        if (failure || code !== 0)
          reject(failure ?? Error('Compute log collection was interrupted.'))
        else resolve()
      })
    })
    db.prepare(
      'insert into cursors values(?,?) on conflict(container) do update set timestamp=max(cursors.timestamp,excluded.timestamp)'
    ).run(container, high)
  } finally {
    clearTimeout(timer)
    for (const reader of readers) reader.close()
  }
}
export function readComputeLogs(
  ref: string,
  name: string,
  stream: string,
  start: string,
  end: string,
  message: string
) {
  return store(ref)
    .prepare(
      'select id,timestamp,severity,message from logs where name=? and stream=? and timestamp>=? and timestamp<? and instr(lower(message),lower(?))>0 order by timestamp desc,id desc limit 100'
    )
    .all(name, stream, Date.parse(start), Date.parse(end), message)
    .map((row) => ({ ...row, timestamp: new Date(Number(row.timestamp)).toISOString() }))
}
