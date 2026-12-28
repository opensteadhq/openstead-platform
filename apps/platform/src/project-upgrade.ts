import type { OpensteadUpgradeEligibility } from 'api-types'
import { UPGRADE_IMAGE, UPGRADE_BLOCK_IMAGE } from './project-upgrade-catalog.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { projectAdmin } from './project-connection-runtime.ts'
import { docker, type RuntimeProject } from './project-runtime.ts'

export const projectUpgrade = new Hono<Env>()
export async function upgradePreflight(p: RuntimeProject): Promise<OpensteadUpgradeEligibility> {
  const errors: OpensteadUpgradeEligibility['validation_errors'][number][] = []
  if (p.status !== 'ACTIVE_HEALTHY') errors.push({ type: 'project_hibernating' })
  if (p.high_availability)
    errors.push({
      type: 'openstead_upgrade_check',
      title: 'High Availability upgrade unavailable',
      message: 'Use a standard database project for this upgrade adapter.',
    })
  const activePitr =
    await sql`select 1 from openstead.project_pitr where project_ref=${p.ref} and state in ('ready','enabling','disabling')`
  if (activePitr.length)
    errors.push({
      type: 'openstead_upgrade_check',
      title: 'Disable point-in-time recovery before upgrading',
      message:
        'Disable PITR and create a database backup before changing the PostgreSQL major version.',
    })
  const replicas =
    await sql`select 1 from openstead.project_replicas where project_ref=${p.ref} and status not in ('REMOVED','INIT_READ_REPLICA_FAILED')`
  if (replicas.length)
    errors.push({
      type: 'openstead_upgrade_check',
      title: 'Read replicas must be removed',
      message: 'Remove read replicas in Infrastructure, then retry the upgrade.',
    })
  let version = String(p.postgres_version ?? '17'),
    bytes = 0
  if (p.status === 'ACTIVE_HEALTHY' && !p.high_availability) {
    const db = projectAdmin(p)
    try {
      const [info] =
        await db`select current_setting('server_version') as version,pg_database_size('postgres')::float8 as bytes`
      version = info.version
      bytes = info.bytes
      const extensions =
        await db`select extname from pg_extension where extname not in ('plpgsql','citext','hstore','pgcrypto','uuid-ossp','btree_gin','btree_gist','pg_trgm','unaccent','tablefunc','ltree')`
      for (const e of extensions)
        errors.push({ type: 'unsupported_extension', extension_name: e.extname })
      const slots = await db`select slot_name from pg_replication_slots`
      for (const s of slots)
        errors.push({ type: 'active_replication_slot', slot_name: s.slot_name })
      const pending =
        await db`select 1 from pg_prepared_xacts union all select 1 from pg_subscription`
      if (pending.length)
        errors.push({
          type: 'openstead_upgrade_check',
          title: 'Pending transactions or subscriptions',
          message: 'Resolve prepared transactions and remove subscriptions before upgrading.',
        })
      const other =
        await db`select datname from pg_database where not datistemplate and datname<>'postgres'`
      for (const d of other)
        errors.push({
          type: 'openstead_upgrade_check',
          title: 'Additional database: ' + d.datname,
          message: 'Move the additional database before upgrading.',
        })
      const space =
        Number(
          await docker([
            'exec',
            `openstead-project-${p.ref}-db`,
            'sh',
            '-c',
            'df -Pk "$PGDATA" | tail -1 | awk \'{print $4}\'',
          ])
        ) * 1024
      if (!Number.isFinite(space) || space < bytes * 2 + 128 * 1024 ** 2)
        errors.push({
          type: 'openstead_upgrade_check',
          title: 'More disk space is needed',
          message: 'Increase disk space in Infrastructure, then retry the upgrade.',
        })
    } finally {
      await db.end()
    }
  }
  const major = Number(version.split('.')[0])
  if (major === 17 && errors.length === 0) {
    const disk = await sql`select 1 from openstead.project_disks where project_ref=${p.ref}`
    try {
      await docker(['image', 'inspect', disk.length ? UPGRADE_BLOCK_IMAGE : UPGRADE_IMAGE])
    } catch {
      errors.push({
        type: 'openstead_upgrade_check',
        title: 'Upgrade temporarily unavailable',
        message: 'The upgrade runtime is being prepared. Try again later or contact support.',
      })
    }
  }
  return {
    eligible: major === 17 && errors.length === 0,
    current_app_version: 'openstead-postgres-' + version,
    current_app_version_release_channel: 'ga',
    latest_app_version: major >= 18 ? 'openstead-postgres-' + version : 'openstead-postgres-18',
    target_upgrade_versions:
      major === 17
        ? [{ postgres_version: '18', release_channel: 'ga', app_version: 'openstead-postgres-18' }]
        : [],
    duration_estimate_hours: 1,
    legacy_auth_custom_roles: [],
    objects_to_be_dropped: [],
    unsupported_extensions: [],
    user_defined_objects_in_internal_schemas: [],
    validation_errors: major >= 18 ? [] : errors,
    warnings: [],
  }
}
async function access(c: Parameters<typeof authenticate>[0], write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  return p
}
projectUpgrade.get('/v1/projects/:ref/upgrade/eligibility', authenticate, async (c) =>
  c.json(await upgradePreflight(await access(c)))
)
projectUpgrade.get('/v1/projects/:ref/upgrade/status', authenticate, async (c) => {
  const p = await access(c),
    tracking = c.req.query('tracking_id')
  if (tracking) z.string().uuid().parse(tracking)
  const [job] =
    await sql`select * from openstead.project_upgrade_jobs where project_ref=${p.ref} and (${tracking ?? null}::uuid is null or id=${tracking ?? null}::uuid) order by created_at desc limit 1`
  return c.json({
    databaseUpgradeStatus: job
      ? {
          initiated_at: job.created_at,
          latest_status_at: job.updated_at,
          target_version: job.target_version,
          status: job.status === 'pending' ? 0 : job.status === 'succeeded' ? 1 : 2,
          progress: job.progress,
          ...(job.error ? { error: job.error } : {}),
        }
      : null,
  })
})
projectUpgrade.post('/v1/projects/:ref/upgrade', authenticate, async (c) => {
  const p = await access(c, true)
  z.object({ target_version: z.literal('18'), release_channel: z.literal('ga').optional() })
    .strict()
    .parse(await c.req.json())
  const result = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(714014)`
    const [current] = await tx<
      (RuntimeProject & { role: string; mfa_enforced: boolean })[]
    >`select p.*,m.role,o.mfa_enforced from openstead.projects p join openstead.memberships m on m.organization_id=p.organization_id join openstead.organizations o on o.id=p.organization_id where p.ref=${p.ref} and m.user_id=${c.get('account').id} for update of p,m,o`
    if (
      !current ||
      !['owner', 'administrator'].includes(current.role) ||
      (current.mfa_enforced && !c.get('mfaVerified'))
    )
      throw new HTTPException(403, { message: 'Your access changed. Refresh and try again.' })
    const [pending] =
      await tx`select * from openstead.project_upgrade_jobs where project_ref=${p.ref} and status='pending'`
    if (pending) return pending
    const preflight = await upgradePreflight(current)
    if (!preflight.eligible)
      throw new HTTPException(409, { message: 'Resolve the upgrade checks and try again.' })
    const [job] =
      await tx`insert into openstead.project_upgrade_jobs(project_ref,target_version,actor_id) values(${p.ref},'18',${c.get('account').id}) returning *`
    await tx`update openstead.projects set status='UPGRADING',updated_at=now() where ref=${p.ref}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.upgrade_requested',${tx.json({ project_ref: p.ref, target_version: '18', tracking_id: job.id })})`
    return job
  })
  return c.json({ tracking_id: result.id }, 202)
})

projectUpgrade.get(
  '/platform/projects/:ref/analytics/endpoints/logs.all',
  authenticate,
  async (c) => {
    const p = await access(c)
    const q = z
      .object({
        sql: z.string().max(12000),
        iso_timestamp_start: z
          .string()
          .transform((value) =>
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value) ? value + 'Z' : value
          )
          .pipe(z.string().datetime({ offset: true })),
        iso_timestamp_end: z
          .string()
          .default('')
          .transform((value) => value || new Date().toISOString())
          .transform((value) =>
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value) ? value + 'Z' : value
          )
          .pipe(z.string().datetime({ offset: true })),
      })
      .refine(
        (value) => Date.parse(value.iso_timestamp_start) <= Date.parse(value.iso_timestamp_end),
        'Choose an end time after the start time.'
      )
      .parse(c.req.query())
    const text = q.sql
      .replace(/--[^\n]*/g, '')
      .replace(/\s+/g, ' ')
      .trim()
    const list =
      /^select id, pg_upgrade_logs\.timestamp, event_message from pg_upgrade_logs(?: where (.*?))? order by timestamp desc limit (\d+)$/i.exec(
        text
      )
    const single =
      /^select id, timestamp, event_message, metadata from pg_upgrade_logs where id = '(\d+)' limit 1$/i.exec(
        text
      )
    const count = /^select count\(\*\) as count from pg_upgrade_logs(?: where (.*))?$/i.exec(text)
    const chart =
      /^select timestamp_trunc\(t.timestamp, (minute|hour|day)\) as timestamp, count\(CASE WHEN NOT \(false OR false\) THEN 1 END\) as ok_count, count\(CASE WHEN false THEN 1 END\) as error_count, count\(CASE WHEN false THEN 1 END\) as warning_count, FROM pg_upgrade_logs t where (.*?) GROUP BY timestamp ORDER BY timestamp ASC$/i.exec(
        text
      )
    if (!list && !single && !count && !chart)
      throw new HTTPException(400, {
        message:
          'Use the upgrade log viewer. Custom analytics SQL is not supported for upgrade logs.',
      })
    let clause = (list?.[1] ?? count?.[1] ?? chart?.[2] ?? '').trim(),
      search = ''
    const searchMatch =
      /^\(?regexp_contains\(event_message, '((?:''|\\.|[^'])*)'\)\)?(?: and |$)/i.exec(clause)
    if (searchMatch) {
      search = searchMatch[1].replaceAll("''", "'").replaceAll('\\\\', '\\')
      clause = clause.slice(searchMatch[0].length)
    }
    if (clause && !/^t\.timestamp > '[0-9T:.Z+-]+'$/i.test(clause))
      throw new HTTPException(400, { message: 'This upgrade log filter is not supported.' })
    if (single && BigInt(single[1]) > 9223372036854775807n)
      throw new HTTPException(400, { message: 'Choose a valid upgrade log entry.' })
    const result = await sql.begin(async (tx) => {
      await tx`set local statement_timeout='3000'`
      return tx`select id::text,event_message,(extract(epoch from timestamp)*1000000)::float8 as timestamp from openstead.project_upgrade_logs where project_ref=${p.ref} and timestamp>=${q.iso_timestamp_start}::timestamptz and timestamp<=${q.iso_timestamp_end}::timestamptz and (${search}='' or event_message ~ ${search}) and (${single?.[1] ?? null}::bigint is null or id=${single?.[1] ?? null}::bigint) order by timestamp desc limit ${Math.min(Number(list?.[2] ?? (single ? 1 : 1000)), 1000)}`
    })
    if (count) return c.json({ result: [{ count: result.length }] })
    if (chart) {
      const buckets = new Map<number, number>(),
        unit = chart[1].toLowerCase(),
        ms = unit === 'day' ? 86400000 : unit === 'hour' ? 3600000 : 60000
      for (const row of result) {
        const bucket = Math.floor(row.timestamp / 1000 / ms) * ms
        buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1)
      }
      return c.json({
        result: [...buckets]
          .sort(([a], [b]) => a - b)
          .map(([timestamp, ok_count]) => ({
            timestamp: timestamp * 1000,
            ok_count,
            error_count: 0,
            warning_count: 0,
          })),
      })
    }
    return c.json({ result: result.map((r) => ({ ...r, metadata: [] })) })
  }
)
