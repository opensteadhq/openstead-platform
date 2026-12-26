import { DatabaseSync } from 'node:sqlite'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
export type ReportEvent = {
  id: string
  timestamp: number
  source: string
  event_message: string
  metadata: unknown
}
export function translateReportSql(input: string) {
  const literals: string[] = []
  let q = input
    .replace(/'(?:''|\\.|[^'\\])*'|"(?:""|\\.|[^"\\])*"|--[^\n]*/g, (token) => {
      if (token.startsWith('--')) return ''
      const quote = token[0]
      const value = token
        .slice(1, -1)
        .replaceAll(quote + quote, quote)
        .replace(/\\(.)/g, '$1')
      const key = `__report_literal_${literals.length}__`
      literals.push("'" + value.replaceAll("'", "''") + "'")
      return key
    })
    .trim()
    .replace(/;$/, '')
  if (
    !/^select\b/i.test(q) ||
    /;|\b(?:attach|detach|pragma|insert|update|delete|drop|alter|create|load_extension|sqlite_master|sqlite_schema)\b/i.test(
      q
    )
  )
    throw new Error('Use a read-only report query.')
  if (
    /\b(?:randomblob|zeroblob|printf|format|generate_series|recursive)\b/i.test(q) ||
    (q.match(/\bselect\b/gi)?.length ?? 0) !== 1 ||
    /\bjoin\b/i.test(q.replace(/cross\s+join\s+unnest\([^)]*\)\s+as\s+\w+/gi, ''))
  )
    throw new Error('Use a bounded service report query.')
  q = q.replace(
    /cross\s+join\s+unnest\(([^)]+)\)\s+as\s+(\w+)/gi,
    (_, value, alias) => `cross join json_each(${value}) as ${alias}`
  )
  const eventAlias = /\bfrom\s+\w+\s+(?:as\s+)?(\w+)\s+cross join json_each/i.exec(q)?.[1]
  if (eventAlias) {
    q = q.replace(/\bcount\(\s*id\s*\)/gi, `count(${eventAlias}.id)`)
    // SQLite's json_each also defines a path column. Group the storage report by its projected fields.
    if (/^select\s+\w+\.path\s+as\s+path\s*,\s*\w+\.search\s+as\s+search\s*,/i.test(q)) {
      q = q.replace(/\bgroup\s+by\s+path\s*,\s*search(?=\s*(?:order\s+by|limit|$))/i, 'group by 1, 2')
    }
  }
  q = q.replace(/`([A-Za-z_][A-Za-z_0-9]*)`/g, '$1')
  // Every UNNEST alias represents a JSON object from the event metadata array.
  const aliases = [...q.matchAll(/json_each\([^)]*\) as (\w+)/gi)].map((m) => m[1])
  for (const alias of aliases)
    q = q.replace(
      new RegExp(`\\b${alias}\\.([a-z_][a-z_0-9]*)`, 'gi'),
      (_, key) => `json_extract(${alias}.value, '$.${key}')`
    )
  if (aliases.includes('request'))
    q = q.replace(/(?<![.\w'"])path(?=\s+like)/gi, "json_extract(request.value, '$.path')")
  q = q.replace(/\b([tf])\.metadata\b/g, 'metadata')
  q = q.replace(
    /to_json_string\(t\)/gi,
    "json_object('pipeline_id_v2',json_extract(metadata,'$[0].pipeline_id_v2'))"
  )
  q = q.replace(/timestamp_trunc\(([^,]+),\s*(minute|hour|day)\)/gi, "timestamp_trunc($1, '$2')")
  q = q.replace(/cast\((timestamp_trunc\([^)]*\)) as datetime\)/gi, '$1')
  q = q.replace(/\b(?:int64|float64)\b/gi, 'real').replace(/,\s*from\b/gi, ' from')
  q = q.replace(
    /approx_quantiles\((cast\(json_value\([^)]*\) as real\)),\s*100\)\[offset\((\d+)\)\]/gi,
    'percentile($1, $2)'
  )
  const trunc = /timestamp_trunc\((?:\w+\.)?timestamp,\s*'(minute|hour|day)'\)/i.exec(q)?.[0]
  if (trunc) q = q.replace(/group by\s+timestamp\b/gi, `group by ${trunc}`)
  q = q.replace(
    /(json_extract\(response.value, '\$.status_code'\))(?=\s+from)/gi,
    '$1 as status_code'
  )
  return q.replace(/__report_literal_(\d+)__/g, (_, index) => literals[Number(index)])
}
function execute(input: { sql: string; events: ReportEvent[] }) {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(
      'create table events(id text,timestamp real,source text,event_message text,metadata text,identifier text,function_id text);'
    )
    const insert = db.prepare('insert into events values(?,?,?,?,?,?,?)')
    for (const e of input.events)
      insert.run(
        e.id,
        e.timestamp,
        e.source,
        e.event_message,
        JSON.stringify(e.metadata),
        (e.metadata as { identifier?: string }[])?.[0]?.identifier ?? null,
        (e.metadata as { function_id?: string }[])?.[0]?.function_id ?? null
      )
    for (const [name, source] of Object.entries({
      edge_logs: 'edge_logs',
      auth_logs: 'auth_logs',
      function_edge_logs: 'function_edge_logs',
      function_logs: 'function_logs',
      postgres_logs: 'postgres_logs',
      realtime_logs: 'realtime_logs',
      storage_logs: 'storage_logs',
      etl_replication_logs: 'etl_replication_logs',
    }))
      db.exec(`create view ${name} as select * from events where source='${source}'`)
    db.function(
      'timestamp_trunc',
      (time, unit) =>
        Math.floor(
          Number(time) / (unit === 'day' ? 86400000000 : unit === 'hour' ? 3600000000 : 60000000)
        ) * (unit === 'day' ? 86400000000 : unit === 'hour' ? 3600000000 : 60000000)
    )
    db.function('json_value', (value, path) => {
      try {
        return (
          JSON.parse(String(value))[String(path).slice(2)] ??
          String(path)
            .slice(2)
            .split('.')
            .reduce((v, k) => v?.[k], JSON.parse(String(value))) ??
          null
        )
      } catch {
        return null
      }
    })
    db.function('regexp_contains', (value, pattern) =>
      value === null ? null : Number(new RegExp(String(pattern)).test(String(value)))
    )
    db.function('starts_with', (value, prefix) =>
      value === null ? null : Number(String(value).startsWith(String(prefix)))
    )
    db.function('safe_divide', (a, b) => (Number(b) === 0 ? null : Number(a) / Number(b)))
    db.function('concat', { varargs: true }, (...values) =>
      values.some((v) => v === null) ? null : values.join('')
    )
    db.aggregate('countif', { start: 0, step: (sum, v) => Number(sum) + (v ? 1 : 0) })
    db.aggregate('percentile', {
      start: '{"values":[],"p":0}',
      step: (raw, v, p) => {
        const state = JSON.parse(String(raw))
        if (v !== null) state.values.push(Number(v))
        state.p = Number(p)
        return JSON.stringify(state)
      },
      result: (raw) => {
        const state = JSON.parse(String(raw)) as { values: number[]; p: number }
        state.values.sort((a, b) => a - b)
        return state.values.length
          ? state.values[Math.floor(((state.values.length - 1) * state.p) / 100)]
          : null
      },
    })
    db.exec('pragma query_only=ON')
    const result: Record<string, unknown>[] = []
    for (const row of db.prepare(translateReportSql(input.sql)).iterate()) {
      if (result.length >= 50000) throw new Error('Narrow the report time range.')
      result.push(row)
    }
    return result
  } finally {
    db.close()
  }
}
if (!isMainThread) {
  try {
    parentPort!.postMessage({ result: execute(workerData) })
  } catch (error) {
    parentPort!.postMessage({ error: 'This report expression is not supported.' })
  }
}
let activeQueries = 0
export function runReportQuery(
  sql: string,
  events: ReportEvent[]
): Promise<Record<string, unknown>[]> {
  translateReportSql(sql)
  if (activeQueries >= 8)
    return Promise.reject(new Error('Report queries are busy. Retry shortly.'))
  if (events.length > 30000 || Buffer.byteLength(JSON.stringify(events)) > 16 * 1024 * 1024)
    return Promise.reject(new Error('Narrow the report time range.'))
  activeQueries++
  return new Promise<Record<string, unknown>[]>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { sql, events },
      resourceLimits: { maxOldGenerationSizeMb: 64 },
    })
    const timer = setTimeout(() => {
      void worker.terminate()
      reject(new Error('Narrow the report time range.'))
    }, 5000)
    worker.once('message', (message) => {
      clearTimeout(timer)
      void worker.terminate()
      message.error ? reject(new Error(message.error)) : resolve(message.result)
    })
    worker.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    worker.once('exit', (code) => {
      activeQueries--
      clearTimeout(timer)
      if (code !== 0) reject(new Error('Report query exceeded its resource limit.'))
    })
  })
}
