import {
  productionPipelineReady,
  pipelineRates,
  ingestPipelineJournal,
  samplePipelineHours,
} from './project-pipeline-metering.ts'
import { projectAdmin } from './project-connection-runtime.ts'
import { config as platformConfig } from './config.ts'
import { randomBytes } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { branchDatabase } from './project-branch-runtime.ts'
import {
  destinationConfig,
  pipelineConfig,
  publicationName,
  sealDestination,
  openDestination,
  publicDestination,
  mergeDestination,
  ETL_IMAGE,
} from './project-pipeline-config.ts'
import {
  pipelineState,
  startPipelineRuntime,
  stopPipelineRuntime,
  removePipelineRuntime,
  removePipelineSourceRuntime,
  validateClickHouse,
} from './project-pipeline-runtime.ts'

export const projectPipelines = new Hono<Env>()
const base = '/platform/replication/:ref'
const v2 = '/platform/replication/v2/:ref/sources/:source_id'
projectPipelines.use('/platform/replication/*', authenticate)
projectPipelines.use('/platform/replication/*', async (c, next) => {
  if (platformConfig.NODE_ENV === 'production' && !productionPipelineReady())
    throw new HTTPException(503, { message: 'Pipelines is not configured for this deployment.' })
  return next()
})
projectPipelines.use('/platform/replication/*', async (c, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next()
  const lock = await sql.reserve()
  try {
    await lock`select pg_advisory_lock(hashtextextended(${c.req.path.split('/')[c.req.path.split('/')[3] === 'v2' ? 4 : 3]},710070))`
    await next()
  } finally {
    await lock`select pg_advisory_unlock_all()`
    lock.release()
  }
})
async function access(c: Context<Env>, write = false) {
  const p = await projectAccess(
    c.get('account').id,
    z
      .string()
      .regex(/^[a-f0-9]{20}$/)
      .parse(c.req.param('ref')),
    write
  )
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (write && platformConfig.NODE_ENV === 'production') {
    const [billing] =
      await sql`select enabled from openstead.pipeline_billing_accounts where organization_id=${p.organization_id}`
    if (!billing?.enabled)
      throw new HTTPException(403, {
        message: 'Enable pipeline usage billing before changing pipelines.',
      })
  }
  const cluster = c.req.query('cluster_id')
  if (cluster && cluster !== 'openstead-local')
    throw new HTTPException(400, { message: 'Unknown pipeline region.' })
  return p
}
async function source(c: Context<Env>, write = false) {
  const p = await access(c, write)
  const [s] =
    await sql`select * from openstead.pipeline_sources where project_ref=${p.ref} and id=${z.coerce.number().int().positive().parse(c.req.param('source_id'))}`
  if (!s) throw new HTTPException(404, { message: 'Pipeline source not found.' })
  return p
}
async function record(c: Context<Env>, write = false) {
  const id = z
    .string()
    .regex(/^[a-f0-9]{24}$/)
    .parse(c.req.param('pipeline_id'))
  const p = await access(c, write)
  const [r] = await sql`select * from openstead.pipelines where project_ref=${p.ref} and id=${id}`
  if (!r) throw new HTTPException(404, { message: 'Pipeline not found.' })
  return { p, r }
}
function wire(r: any) {
  return {
    cluster_id: 'openstead-local',
    id: r.id,
    tenant_id: r.project_ref,
    source_id: Number(r.source_id),
    source_name: r.project_ref,
    destination_id: Number(r.destination_id),
    destination_name: r.name,
    replicator_id: 1,
    config: r.config,
    lifecycle_state: 'ready',
  }
}
function destination(r: any) {
  return {
    id: Number(r.destination_id),
    tenant_id: r.project_ref,
    name: r.name,
    config: publicDestination(openDestination(r.destination_encrypted)),
  }
}
projectPipelines.get('/platform/replication/regions', async (c) =>
  c.json({
    default_cluster_id: 'openstead-local',
    regions: [
      {
        cluster_id: 'openstead-local',
        region_code: null,
        region_name: 'Openstead development',
        accepts_new_pipelines: true,
      },
    ],
  })
)
projectPipelines.get(base + '/sources', async (c) => {
  const p = await access(c),
    rows = await sql`select id from openstead.pipeline_sources where project_ref=${p.ref}`
  return c.json({
    sources: rows.map((r) => ({
      tenant_id: p.ref,
      id: Number(r.id),
      name: p.ref,
      config: { host: p.ref, port: 5432, name: 'postgres', username: 'postgres' },
    })),
  })
})
projectPipelines.post(base + '/tenants-sources', async (c) => {
  const p = await access(c, true),
    db = branchDatabase(p)
  try {
    const [r] = await db`show wal_level`
    if (r.wal_level !== 'logical')
      throw new HTTPException(409, {
        message: 'Logical replication must be enabled before using Pipelines.',
      })
  } finally {
    await db.end()
  }
  const [r] =
    await sql`insert into openstead.pipeline_sources(project_ref) values(${p.ref}) on conflict(project_ref) do update set project_ref=excluded.project_ref returning id`
  return c.json({ tenant_id: p.ref, source_id: Number(r.id) })
})
projectPipelines.delete(base + '/tenants', async (c) => {
  const p = await access(c, true),
    rows = await sql`select id from openstead.pipelines where project_ref=${p.ref}`
  if (rows.length)
    throw new HTTPException(409, { message: 'Delete all pipelines before disabling Pipelines.' })
  await removePipelineSourceRuntime(p)
  await sql`delete from openstead.pipeline_sources where project_ref=${p.ref}`
  return c.json({})
})
for (const route of ['pipelines', 'destinations'])
  projectPipelines.get(base + '/' + route, async (c) => {
    const p = await access(c),
      rows =
        await sql`select * from openstead.pipelines where project_ref=${p.ref} order by created_at`
    return c.json(
      route === 'pipelines'
        ? { pipelines: rows.map(wire) }
        : { destinations: rows.map(destination) }
    )
  })
projectPipelines.get(base + '/destinations/:destination_id', async (c) => {
  const p = await access(c),
    [r] =
      await sql`select * from openstead.pipelines where project_ref=${p.ref} and destination_id=${z.coerce.number().int().positive().parse(c.req.param('destination_id'))}`
  if (!r) throw new HTTPException(404, { message: 'Destination not found.' })
  return c.json(destination(r))
})
projectPipelines.get(base + '/pipelines/:pipeline_id', async (c) =>
  c.json(wire((await record(c)).r))
)
projectPipelines.get(base + '/pipelines/:pipeline_id/status', async (c) => {
  const { r } = await record(c)
  return c.json({ pipeline_id: r.id, status: await pipelineState(r.id) })
})
projectPipelines.get(base + '/pipelines/:pipeline_id/version', async (c) => {
  const { r } = await record(c)
  return c.json({ pipeline_id: r.id, version: { id: 1, name: ETL_IMAGE.split(':')[1] } })
})
projectPipelines.post(base + '/pipelines/validate', async (c) => {
  const p = await access(c),
    body = z
      .object({ source_id: z.number().int().positive(), config: pipelineConfig })
      .parse(await c.req.json())
  const [s] =
    await sql`select id from openstead.pipeline_sources where project_ref=${p.ref} and id=${body.source_id}`
  if (!s) throw new HTTPException(404, { message: 'Pipeline source not found.' })
  const db = branchDatabase(p)
  try {
    const [pub] =
      await db`select pubname,puballtables from pg_publication where pubname=${body.config.publication_name}`
    const failures = []
    if (!pub)
      failures.push({
        name: 'publication',
        reason: 'The selected publication does not exist.',
        failure_type: 'critical',
      })
    else {
      if (pub.puballtables)
        failures.push({
          name: 'publication',
          reason: 'Select application tables explicitly to exclude ETL internal tables.',
          failure_type: 'critical',
        })
      const tables =
        await db`select c.relname from pg_publication_tables t join pg_namespace n on n.nspname=t.schemaname join pg_class c on c.relnamespace=n.oid and c.relname=t.tablename where t.pubname=${pub.pubname} and not exists(select 1 from pg_index i where i.indrelid=c.oid and i.indisprimary and i.indimmediate)`
      for (const t of tables)
        failures.push({
          name: t.relname,
          reason: 'A nondeferrable primary key is required.',
          failure_type: 'critical',
        })
    }
    return c.json({ validation_failures: failures })
  } finally {
    await db.end()
  }
})
projectPipelines.post(base + '/destinations/validate', async (c) => {
  await access(c, true)
  const b = z
    .object({ config: destinationConfig })
    .passthrough()
    .parse(await c.req.json())
  try {
    await validateClickHouse(b.config)
    return c.json({ validation_failures: [] })
  } catch {
    return c.json({
      validation_failures: [
        {
          name: 'destination',
          reason:
            'Could not connect to the destination. Check its endpoint, database, and credentials.',
          failure_type: 'critical',
        },
      ],
    })
  }
})
const creation = z
  .object({
    source_id: z.number().int().positive(),
    destination_name: z.string().trim().min(1).max(100),
    destination_config: destinationConfig,
    pipeline_config: pipelineConfig,
  })
  .strict()
projectPipelines.post(base + '/destinations-pipelines', async (c) => {
  const p = await access(c, true),
    b = creation.parse(await c.req.json())
  const [s] =
    await sql`select id from openstead.pipeline_sources where project_ref=${p.ref} and id=${b.source_id}`
  if (!s) throw new HTTPException(404, { message: 'Pipeline source not found.' })
  const count =
    await sql`select count(*)::int as total from openstead.pipelines where project_ref=${p.ref}`
  if (count[0].total >= 3)
    throw new HTTPException(409, {
      message: 'This development project supports up to three pipelines.',
    })
  await validateClickHouse(b.destination_config)
  const id = randomBytes(12).toString('hex')
  const [r] =
    await sql`insert into openstead.pipelines(id,project_ref,source_id,name,destination_encrypted,config) values(${id},${p.ref},${b.source_id},${b.destination_name},${sealDestination(b.destination_config)},${sql.json(b.pipeline_config)}) returning *`
  return c.json({ pipeline_id: id, destination_id: Number(r.destination_id) }, 201)
})
projectPipelines.post(base + '/destinations-pipelines/:destination_id/:pipeline_id', async (c) => {
  const { r } = await record(c, true)
  if (String(r.destination_id) !== c.req.param('destination_id'))
    throw new HTTPException(404, { message: 'Destination not found.' })
  if ((await pipelineState(r.id)).name === 'started')
    throw new HTTPException(409, { message: 'Stop the pipeline before editing its configuration.' })
  const b = z
    .object({
      source_id: z.number().int().positive(),
      destination_name: z.string().trim().min(1).max(100),
      destination_config: destinationConfig,
      pipeline_config: pipelineConfig,
    })
    .strict()
    .parse(await c.req.json())
  const d = mergeDestination(b.destination_config, openDestination(r.destination_encrypted))
  await validateClickHouse(d)
  await sql`update openstead.pipelines set name=${b.destination_name},destination_encrypted=${sealDestination(d)},config=${sql.json(b.pipeline_config)},updated_at=now() where id=${r.id}`
  return c.json({ pipeline_id: r.id, destination_id: Number(r.destination_id) })
})
for (const action of ['start', 'stop', 'restart'])
  projectPipelines.post(base + '/pipelines/:pipeline_id/' + action, async (c) => {
    const { p, r } = await record(c, true)
    if (action !== 'start') {
      await stopPipelineRuntime(r.id)
      const meter = { id: r.id, project_ref: p.ref, organization_id: p.organization_id }
      await ingestPipelineJournal(meter)
      await samplePipelineHours(meter)
    }
    if (action !== 'stop' && p.status !== 'ACTIVE_HEALTHY')
      throw new HTTPException(409, {
        message: 'The project must be active before starting a pipeline.',
      })
    if (action !== 'stop')
      await startPipelineRuntime(
        p,
        r.id,
        pipelineConfig.parse(r.config),
        openDestination(r.destination_encrypted)
      )
    await sql`update openstead.pipelines set desired_running=${action !== 'stop'} where id=${r.id}`
    return c.json({ pipeline_id: r.id })
  })
projectPipelines.delete(
  base + '/destinations-pipelines/:destination_id/:pipeline_id',
  async (c) => {
    const { p, r } = await record(c, true)
    if (String(r.destination_id) !== c.req.param('destination_id'))
      throw new HTTPException(404, { message: 'Destination not found.' })
    await stopPipelineRuntime(r.id)
    const meter = { id: r.id, project_ref: p.ref, organization_id: p.organization_id }
    await ingestPipelineJournal(meter)
    await samplePipelineHours(meter)
    await removePipelineRuntime(r.id)
    const db = branchDatabase(p)
    try {
      await db`select pg_drop_replication_slot(slot_name) from pg_replication_slots where not active and (slot_name=${'supabase_etl_apply_' + r.id} or starts_with(slot_name,${'supabase_etl_table_sync_' + r.id + '_'}))`
    } finally {
      await db.end()
    }
    const admin = projectAdmin(p)
    try {
      const role = 'openstead_etl_' + r.id
      const [exists] = await admin`select 1 from pg_roles where rolname=${role}`
      if (exists) {
        await admin`reassign owned by ${admin(role)} to openstead_admin`
        await admin`drop owned by ${admin(role)}`
        await admin`drop role ${admin(role)}`
      }
    } finally {
      await admin.end()
    }
    await sql`delete from openstead.pipelines where id=${r.id}`
    return c.json({ pipeline_id: r.id, destination_id: Number(r.destination_id) })
  }
)
projectPipelines.get(v2 + '/publications', async (c) => {
  const p = await source(c),
    db = branchDatabase(p)
  try {
    return c.json({
      publications:
        await db`select pubname as name from pg_publication where not puballtables and pubname not like 'supabase_realtime%' order by pubname`,
    })
  } finally {
    await db.end()
  }
})
projectPipelines.get(v2 + '/tables', async (c) => {
  const p = await source(c),
    db = branchDatabase(p)
  try {
    return c.json({
      tables:
        await db`select c.oid::int as id,n.nspname as schema,c.relname as name,case when c.relkind='p' then 'partitioned_table' else 'table' end as kind,(select inhparent::int from pg_inherits where inhrelid=c.oid limit 1) as partition_parent_id from pg_class c join pg_namespace n on n.oid=c.relnamespace where c.relkind in ('r','p') and n.nspname not like 'pg_%' and n.nspname not in ('information_schema','auth','storage','etl','extensions','realtime','vault','cron','net','pgmq','pgmq_public','graphql','graphql_public','supabase_migrations','supabase_functions','openstead_internal','unexposed','pgsodium','pgsodium_masks') order by c.relname`,
    })
  } finally {
    await db.end()
  }
})
async function publication(db: ReturnType<typeof branchDatabase>, name: string) {
  const [pub] = await db`select * from pg_publication where pubname=${name}`
  if (!pub) throw new HTTPException(404, { message: 'Publication not found.' })
  const tables =
    await db`select c.oid::int as id,n.nspname as schema,c.relname as name,case when c.relkind='p' then 'partitioned_table' else 'table' end as kind,null::int as partition_parent_id from pg_publication_tables t join pg_namespace n on n.nspname=t.schemaname join pg_class c on c.relnamespace=n.oid and c.relname=t.tablename where t.pubname=${name}`
  const operations = [
    ...(pub.pubinsert ? ['insert'] : []),
    ...(pub.pubupdate ? ['update'] : []),
    ...(pub.pubdelete ? ['delete'] : []),
    ...(pub.pubtruncate ? ['truncate'] : []),
  ]
  return {
    name,
    config: {
      type: pub.puballtables ? 'all_tables' : 'tables',
      tables: tables.map((t) => ({ ...t, columns: null, row_filter: null })),
      operations,
      publish_via_partition_root: pub.pubviaroot,
    },
    tables,
  }
}
projectPipelines.get(v2 + '/publications/:publication_name', async (c) => {
  const p = await source(c),
    db = branchDatabase(p)
  try {
    return c.json(await publication(db, publicationName.parse(c.req.param('publication_name'))))
  } finally {
    await db.end()
  }
})
projectPipelines.put(v2 + '/publications/:publication_name', async (c) => {
  const p = await source(c, true),
    db = branchDatabase(p),
    name = publicationName.parse(c.req.param('publication_name'))
  const b = z
    .object({
      type: z.literal('tables'),
      tables: z
        .array(z.object({ id: z.number().int().positive() }))
        .min(1)
        .max(1000),
      operations: z.array(z.enum(['insert', 'update', 'delete', 'truncate'])).min(1),
      publish_via_partition_root: z.boolean().default(true),
    })
    .strict()
    .parse(await c.req.json())
  try {
    await db.begin(async (tx) => {
      const tables =
        await tx`select c.oid::int as id,n.nspname as schema,c.relname as name from pg_class c join pg_namespace n on n.oid=c.relnamespace where c.oid in ${tx(b.tables.map((t) => t.id))} and c.relkind in ('r','p') and n.nspname not like 'pg_%' and n.nspname not in ('information_schema','auth','storage','etl','extensions','realtime','vault','cron','net','pgmq','pgmq_public','graphql','graphql_public','supabase_migrations','supabase_functions','openstead_internal','unexposed','pgsodium','pgsodium_masks')`
      if (tables.length !== new Set(b.tables.map((t) => t.id)).size)
        throw new HTTPException(400, { message: 'Select existing application tables.' })
      const quoted = tables
        .map((t) => `"${t.schema.replaceAll('"', '""')}"."${t.name.replaceAll('"', '""')}"`)
        .join(',')
      const [exists] = await tx`select 1 from pg_publication where pubname=${name}`
      if (exists) {
        const used =
          await sql`select id from openstead.pipelines where project_ref=${p.ref} and config->>'publication_name'=${name}`
        for (const r of used)
          if ((await pipelineState(r.id)).name === 'started')
            throw new HTTPException(409, {
              message: 'Stop pipelines using this publication before changing its tables.',
            })
        await tx.unsafe(`ALTER PUBLICATION "${name}" SET TABLE ${quoted}`)
      } else await tx.unsafe(`CREATE PUBLICATION "${name}" FOR TABLE ${quoted}`)
      await tx.unsafe(
        `ALTER PUBLICATION "${name}" SET (publish='${[...new Set(b.operations)].join(',')}',publish_via_partition_root=${b.publish_via_partition_root})`
      )
    })
    return c.json(await publication(db, name))
  } finally {
    await db.end()
  }
})
projectPipelines.get(v2 + '/tables/:table_id/columns', async (c) => {
  const p = await source(c),
    db = branchDatabase(p),
    id = z.coerce.number().int().positive().parse(c.req.param('table_id'))
  try {
    return c.json({
      columns:
        await db`select a.attname as name,a.attnum as ordinal_position,format_type(a.atttypid,a.atttypmod) as type,not a.attnotnull as nullable,exists(select 1 from pg_index i where i.indrelid=c.oid and i.indisprimary and a.attnum=any(i.indkey)) as primary_key from pg_attribute a join pg_class c on c.oid=a.attrelid join pg_namespace n on n.oid=c.relnamespace where a.attrelid=${id} and a.attnum>0 and not a.attisdropped and n.nspname not like 'pg_%' and n.nspname not in ('information_schema','auth','storage','etl','extensions','realtime','vault','cron','net','pgmq','pgmq_public','graphql','graphql_public','supabase_migrations','supabase_functions','openstead_internal','unexposed','pgsodium','pgsodium_masks') order by a.attnum`,
    })
  } finally {
    await db.end()
  }
})
projectPipelines.get(
  base + '/sources/:source_id/publications/:publication_name/cost-estimate',
  async (c) => {
    const p = await source(c),
      db = branchDatabase(p),
      name = publicationName.parse(c.req.param('publication_name'))
    try {
      await publication(db, name)
      const tables =
        await db`select schemaname as schema,tablename as name,pg_total_relation_size(format('%I.%I',schemaname,tablename)::regclass)::float8 as estimated_bytes,false as is_row_filtered from pg_publication_tables where pubname=${name}`
      const rates =
        platformConfig.NODE_ENV === 'production' ? pipelineRates() : { hour: 0, copy: 0, stream: 0 }
      return c.json({
        currency: 'usd',
        pipeline: { hourly_cost: rates.hour, monthly_cost: rates.hour * 730 },
        table_copy: {
          rate_per_gb: rates.copy,
          total_bytes: tables.reduce((n, t) => n + t.estimated_bytes, 0),
          total_cost: (tables.reduce((n, t) => n + t.estimated_bytes, 0) / 1e9) * rates.copy,
          tables: tables.map((t) => ({
            ...t,
            estimated_cost: (t.estimated_bytes / 1e9) * rates.copy,
          })),
        },
        streaming: { rate_per_gb: rates.stream },
      })
    } finally {
      await db.end()
    }
  }
)
projectPipelines.get(base + '/pipelines/:pipeline_id/replication-status', async (c) => {
  const { p, r } = await record(c),
    db = branchDatabase(p)
  try {
    const [exists] = await db`select to_regclass('etl.replication_state') is not null as present`
    if (!exists.present) return c.json({ pipeline_id: r.id, table_statuses: [] })
    const rows =
      await db`select s.id::float8 as id,s.table_id::int as table_id,n.nspname as schema,c.relname as name,s.state::text as state from etl.replication_state s join pg_class c on c.oid=s.table_id join pg_namespace n on n.oid=c.relnamespace where s.pipeline_id_v2=${r.id} and s.is_current`
    const slots = await db`select s.slot_name,s.active,s.wal_status,
      case when s.restart_lsn is not null then greatest(0,pg_wal_lsn_diff(pg_current_wal_lsn(),s.restart_lsn))::float8 end as restart_lsn_bytes,
      case when s.confirmed_flush_lsn is not null then greatest(0,pg_wal_lsn_diff(pg_current_wal_lsn(),s.confirmed_flush_lsn))::float8 end as confirmed_flush_lsn_bytes,
      s.safe_wal_size::float8 as safe_wal_size_bytes,
      extract(epoch from r.write_lag)::float8*1000 as write_lag,
      extract(epoch from r.flush_lag)::float8*1000 as flush_lag,
      extract(epoch from (clock_timestamp()-r.reply_time))::float8*1000 as reply_time_lag
      from pg_replication_slots s left join pg_stat_replication r on r.pid=s.active_pid
      where s.slot_name=${'supabase_etl_apply_' + r.id} or starts_with(s.slot_name,${'supabase_etl_table_sync_' + r.id + '_'})`
    const lag = (name: string) => {
      const slot = slots.find((s) => s.slot_name === name)
      if (!slot) return null
      const { slot_name: _, ...metrics } = slot
      return metrics
    }
    const names: Record<string, string> = {
      init: 'queued',
      data_sync: 'copying_table',
      finished_copy: 'copied_table',
      sync_done: 'following_wal',
      ready: 'following_wal',
    }
    return c.json({
      pipeline_id: r.id,
      apply_lag: lag('supabase_etl_apply_' + r.id),
      table_statuses: rows.map((t) => ({
        ...t,
        table_name: t.name,
        table_sync_lag: lag('supabase_etl_table_sync_' + r.id + '_' + t.table_id),
        state:
          t.state === 'errored'
            ? {
                name: 'error',
                reason: 'The ETL table worker reported an error. Review pipeline logs.',
                retry_policy: { policy: 'manual_retry' },
              }
            : { name: names[t.state] ?? 'queued' },
      })),
    })
  } finally {
    await db.end()
  }
})
