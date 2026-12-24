import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { sql } from './database.ts'
const directory = resolve(process.env.OPENSTEAD_EDGE_LOG_DIR ?? '.data/edge-logs')
mkdirSync(directory, { recursive: true, mode: 0o700 })
const stores = new Map<string, DatabaseSync>()
function store(ref: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  let db = stores.get(ref)
  if (!db) {
    db = new DatabaseSync(resolve(directory, ref + '.sqlite'))
    db.exec(`pragma journal_mode=WAL; pragma synchronous=FULL; pragma busy_timeout=5000;
      create table if not exists invocations(id text primary key,function_id text not null,timestamp integer not null,method text not null,status integer not null,duration real not null);
      create index if not exists invocation_function_time on invocations(function_id,timestamp);`)
    stores.set(ref, db)
  }
  return db
}
export function recordEdgeInvocation(
  ref: string,
  functionId: string,
  method: string,
  status: number,
  duration: number
) {
  const db = store(ref)
  db.prepare('insert into invocations values(?,?,?,?,?,?)').run(
    randomUUID(),
    functionId,
    Date.now(),
    method,
    status,
    duration
  )
  db.prepare('delete from invocations where timestamp<?').run(Date.now() - 7 * 86400000)
}
export const projectEdgeTelemetry = new Hono<Env>()
projectEdgeTelemetry.get(
  '/platform/projects/:ref/analytics/endpoints/functions.combined-stats',
  authenticate,
  async (c) => {
    const p = await projectAccess(c.get('account').id, c.req.param('ref'))
    if (p.mfa_enforced && !c.get('mfaVerified'))
      throw new HTTPException(403, { message: 'Complete MFA verification.' })
    const q = z
      .object({ function_id: z.string().uuid(), interval: z.enum(['15min', '1hr', '3hr', '1day']) })
      .parse(c.req.query())
    const [f] =
      await sql`select id from openstead.edge_functions where project_ref=${p.ref} and id=${q.function_id}`
    if (!f) throw new HTTPException(404, { message: 'Function not found.' })
    const ranges = { '15min': 900000, '1hr': 3600000, '3hr': 10800000, '1day': 86400000 }
    const width = ranges[q.interval] / 60
    const rows = store(p.ref)
      .prepare(`select cast(timestamp/? as integer)*? as timestamp,count(*) as requests_count,
    sum(status between 200 and 299) as success_count,sum(status between 300 and 399) as redirect_count,
    sum(status between 400 and 499) as client_err_count,sum(status>=500) as server_err_count,
    avg(duration) as avg_execution_time,max(duration) as max_execution_time
    from invocations where function_id=? and timestamp>=? group by 1 order by 1`)
      .all(width, width, q.function_id, Date.now() - ranges[q.interval])
    return c.json({
      result: rows.map((row) => ({
        ...row,
        timestamp: new Date(Number(row.timestamp)).toISOString(),
      })),
      error: null,
    })
  }
)
