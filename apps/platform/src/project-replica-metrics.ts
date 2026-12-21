import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import type { Env } from './security.ts'
export async function getReplicaMetrics(c: Context<Env>, ref: string, id: string) {
  const [r] =
    await sql`select * from openstead.project_replicas where project_ref=${ref} and identifier=${id} and status<>'REMOVED'`
  if (!r) throw new HTTPException(404, { message: 'Replica not found in this project.' })
  const end = z.coerce.date().parse(c.req.query('endDate') ?? new Date()),
    start = z.coerce.date().parse(c.req.query('startDate') ?? new Date(end.getTime() - 3600000))
  if (
    start >= end ||
    end.getTime() - start.getTime() > 8 * 86400000 ||
    end.getTime() > Date.now() + 60000
  )
    throw new HTTPException(400, { message: 'Select a valid metrics window of up to eight days.' })
  const intervals = {
    '1m': 60,
    '5m': 300,
    '10m': 600,
    '30m': 1800,
    '1h': 3600,
    '3h': 10800,
    '1d': 86400,
  } as const
  const interval = z
    .enum(['1m', '5m', '10m', '30m', '1h', '3h', '1d'])
    .parse(c.req.query('interval') ?? '1m')
  const attribute = 'physical_replication_lag_physical_replication_lag_seconds'
  const attrs = z
    .array(z.string().min(1).max(100))
    .max(40)
    .parse(
      (c.req.queries('attributes') ?? c.req.queries('attributes[]') ?? [attribute]).flatMap((v) =>
        v.split(',')
      )
    )
  const rows =
    await sql`select date_bin(${intervals[interval]}*interval '1 second',sampled_at,timestamptz '2000-01-01') as period_start,max(lag_seconds)::float8 as lag from openstead.replica_lag_samples where identifier=${id} and sampled_at>=${start} and sampled_at<=${end} and lag_seconds is not null group by 1 order by 1`
  const include = attrs.includes(attribute),
    values = rows.map((r) => Number(r.lag)),
    total = values.length ? Math.max(...values) : 0
  return c.json({
    data: rows.map((r) => ({
      period_start: r.period_start.toISOString(),
      values: include ? { [attribute]: String(r.lag) } : {},
    })),
    series:
      include && rows.length
        ? {
            [attribute]: {
              yAxisLimit: Math.max(1, total),
              format: 'seconds',
              total,
              totalAverage: values.reduce((a, b) => a + b, 0) / values.length,
            },
          }
        : {},
    errors: Object.fromEntries(
      attrs
        .filter((a) => a !== attribute)
        .map((a) => [a, { message: 'This replica metric is not collected by the local adapter.' }])
    ),
  })
}
