import { getReplicaMetrics } from './project-replica-metrics.ts'
import { readProjectDisk } from './project-block-storage.ts'
import postgres from 'postgres'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import type { Context } from 'hono'
import type { Env } from './security.ts'
import { sql } from './database.ts'
import { projectAccess } from './projects.ts'
import { docker, openRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'

const pending = new Map<string, Promise<void>>()
export async function sampleProjectMetrics(p: RuntimeProject) {
  const running = pending.get(p.ref)
  if (running) return running
  const work = (async () => {
    if (p.status !== 'ACTIVE_HEALTHY' || !p.runtime_secrets || !p.db_port) return
    const [recent] =
      await sql`select 1 from openstead.project_resource_metrics where project_ref=${p.ref} and sampled_at>now()-interval '20 seconds' limit 1`
    if (recent) return
    const ref = z
        .string()
        .regex(/^[a-f0-9]{20}$/)
        .parse(p.ref),
      name = 'openstead-project-' + ref + '-db'
    const stats = z
      .object({ CPUPerc: z.string(), MemPerc: z.string() })
      .parse(JSON.parse(await docker(['stats', '--no-stream', '--format', '{{json .}}', name])))
    const quota = z
      .object({
        NanoCpus: z.number(),
        Memory: z.number(),
        CpuQuota: z.number(),
        CpuPeriod: z.number(),
      })
      .parse(JSON.parse(await docker(['inspect', '--format', '{{json .HostConfig}}', name])))
    const cpuAllocation =
      quota.NanoCpus > 0
        ? quota.NanoCpus / 1e9
        : quota.CpuQuota > 0 && quota.CpuPeriod > 0
          ? quota.CpuQuota / quota.CpuPeriod
          : null
    const cpu = cpuAllocation
        ? parseFloat(stats.CPUPerc) / cpuAllocation
        : parseFloat(stats.CPUPerc),
      ram = parseFloat(stats.MemPerc)
    if (!Number.isFinite(cpu) || !Number.isFinite(ram) || quota.Memory <= 0)
      throw Error('Invalid runtime metrics')
    const secret = openRuntimeSecrets(p.runtime_secrets)
    const db = postgres({
      host: '127.0.0.1',
      port: p.db_port,
      username: 'openstead_admin',
      password: secret.adminPassword,
      database: 'postgres',
      max: 1,
      connect_timeout: 3,
      connection: { statement_timeout: 3000 },
    })
    try {
      const [reading] =
        await db`select pg_database_size(current_database())::float8 as database_bytes,(select count(*)::int from pg_stat_activity where backend_type='client backend') as connections,(select coalesce(sum(size),0)::float8 from pg_ls_waldir()) as wal_bytes`
      const [managed] = await sql`select 1 from openstead.project_disks where project_ref=${ref}`
      const disk = managed ? await readProjectDisk(ref) : null
      await sql`insert into openstead.project_resource_metrics(project_ref,sampled_at,cpu_percent,ram_percent,database_bytes,connections,disk_capacity,disk_system,disk_wal) values(${ref},now(),${Math.max(0, cpu)},${Math.max(0, ram)},${reading.database_bytes},${reading.connections},${disk?.capacity ?? null},${disk ? Math.max(0, disk.used - reading.database_bytes - reading.wal_bytes) : null},${disk ? reading.wal_bytes : null})`
    } finally {
      await db.end()
    }
  })()
  pending.set(p.ref, work)
  try {
    await work
  } finally {
    pending.delete(p.ref)
  }
}
export async function collectProjectMetrics() {
  const projects = await sql<
    RuntimeProject[]
  >`select * from openstead.projects where status='ACTIVE_HEALTHY' and runtime_secrets is not null`
  for (const p of projects) {
    try {
      await sampleProjectMetrics(p)
    } catch {
      console.error('A project metrics sample was unavailable. Collection will retry.')
    }
  }
  await sql`delete from openstead.project_resource_metrics where sampled_at<now()-interval '7 days'`
}
const intervals = {
  '1m': 60,
  '5m': 300,
  '10m': 600,
  '30m': 1800,
  '1h': 3600,
  '3h': 10800,
  '1d': 86400,
} as const
const supported = [
  'avg_cpu_usage',
  'max_cpu_usage',
  'ram_usage',
  'pg_database_size',
  'pg_stat_database_num_backends',
  'disk_fs_size',
  'disk_fs_used_system',
  'disk_fs_used_wal',
] as const
export async function getProjectMetrics(c: Context<Env>) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (p.status !== 'ACTIVE_HEALTHY')
    throw new HTTPException(409, { message: 'Resume the project to read metrics.' })
  const identifier = c.req.query('databaseIdentifier')
  if (identifier && identifier !== p.ref) return getReplicaMetrics(c, p.ref, identifier)
  let end = z.coerce.date().parse(c.req.query('endDate') ?? new Date()),
    start = z.coerce.date().parse(c.req.query('startDate') ?? new Date(end.getTime() - 3600000))
  if (
    start >= end ||
    end.getTime() - start.getTime() > 8 * 86400000 ||
    end.getTime() > Date.now() + 60000
  )
    throw new HTTPException(400, { message: 'Select a valid metrics window of up to eight days.' })
  const interval = z
    .enum(['1m', '5m', '10m', '30m', '1h', '3h', '1d'])
    .parse(c.req.query('interval') ?? '1h')
  const attributes = (
    c.req.queries('attributes') ??
    c.req.queries('attributes[]') ?? [
      ...supported,
      'disk_fs_size',
      'disk_fs_used_system',
      'disk_fs_used_wal',
      'disk_io_budget',
    ]
  ).flatMap((a) => a.split(','))
  z.array(z.string().min(1).max(100)).max(40).parse(attributes)
  try {
    await sampleProjectMetrics(p)
  } catch {
    throw new HTTPException(503, { message: 'Runtime metrics are unavailable. Retry shortly.' })
  }
  if (!c.req.query('endDate')) end = new Date()
  // A newly collected sample may be milliseconds after a window anchored at page mount.
  const rows =
    await sql`select date_bin(${intervals[interval]}*interval '1 second',sampled_at,timestamptz '2000-01-01') as period_start,avg(cpu_percent)::float8 as avg_cpu_usage,max(cpu_percent)::float8 as max_cpu_usage,max(ram_percent)::float8 as ram_usage,max(database_bytes)::float8 as pg_database_size,max(connections)::int as pg_stat_database_num_backends,max(disk_capacity)::float8 as disk_fs_size,max(disk_system)::float8 as disk_fs_used_system,max(disk_wal)::float8 as disk_fs_used_wal from openstead.project_resource_metrics where project_ref=${p.ref} and sampled_at>=${start} and sampled_at<=${end} group by 1 order by 1`
  const series: Record<
    string,
    { yAxisLimit: number; format: string; total: number; totalAverage: number }
  > = {}
  const available = supported.filter((attr) => rows.some((r) => r[attr] !== null))
  for (const attr of available) {
    if (!attributes.includes(attr)) continue
    const values = rows.filter((r) => r[attr] !== null).map((r) => Number(r[attr]))
    if (!values.length) continue
    const total = Math.max(...values)
    series[attr] = {
      yAxisLimit: attr === 'pg_database_size' || attr.startsWith('disk_fs_') ? total : 100,
      format:
        attr === 'pg_database_size' || attr.startsWith('disk_fs_')
          ? 'bytes'
          : attr === 'pg_stat_database_num_backends'
            ? 'number'
            : 'percent',
      total,
      totalAverage: values.reduce((a, b) => a + b, 0) / values.length,
    }
  }
  const errors = Object.fromEntries(
    attributes
      .filter((a) => !available.includes(a as (typeof supported)[number]))
      .map((a) => [a, { message: 'This runtime does not expose this metric.' }])
  )
  return c.json({
    data: rows.map((r) => ({
      period_start: r.period_start.toISOString(),
      values: Object.fromEntries(
        available
          .filter((a) => attributes.includes(a) && r[a] !== null)
          .map((a) => [a, String(r[a])])
      ),
    })),
    series,
    errors,
  })
}
