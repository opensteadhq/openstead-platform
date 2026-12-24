import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import type { TransactionSql } from 'postgres'
import { sql } from './database.ts'
import { authenticate, randomToken, type Env } from './security.ts'
import { projectAccess, createProject } from './projects.ts'
import {
  branchDatabase,
  branchSnapshot,
  branchDiff,
  branchFingerprint,
  branchSchemas,
} from './project-branch-runtime.ts'
import { planTableQuery } from './table-query-plan.ts'

export const projectBranches = new Hono<Env>()
const name = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/)
type Branch = {
  project_ref: string
  parent_project_ref: string
  name: string
  git_branch: string | null
  persistent: boolean
  with_data: boolean
  baseline: string | null
  status: string
  created_at: Date
  updated_at: Date
  review_requested_at: Date | null
}
async function access(c: Context<Env>, ref: string, write = false) {
  const p = await projectAccess(c.get('account').id, ref, write)
  const grant = c.get('tokenGrant')
  if (grant?.organizationIds && !grant.organizationIds.includes(String(p.organization_id)))
    throw new HTTPException(404, { message: 'Project not found.' })
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  return p
}
function present(row: Branch) {
  return {
    id: row.project_ref,
    name: row.name,
    project_ref: row.project_ref,
    parent_project_ref: row.parent_project_ref,
    is_default: false,
    persistent: row.persistent,
    git_branch: row.git_branch ?? undefined,
    with_data: row.with_data,
    status:
      row.status === 'ACTIVE_HEALTHY'
        ? 'MIGRATIONS_PASSED'
        : row.status === 'INIT_FAILED'
          ? 'MIGRATIONS_FAILED'
          : 'CREATING_PROJECT',
    preview_project_status: row.status,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    review_requested_at: row.review_requested_at?.toISOString(),
  }
}
async function record(id: string) {
  const [row] = await sql<
    Branch[]
  >`select b.*,p.status from openstead.project_branches b join openstead.projects p on p.ref=b.project_ref where b.project_ref=${id} and p.status<>'REMOVED'`
  if (!row) throw new HTTPException(404, { message: 'Branch not found.' })
  return row
}
async function context(c: Context<Env>) {
  const b = await record(c.req.param('id')!),
    branch = await access(c, b.project_ref, true),
    parent = await access(c, b.parent_project_ref, true)
  if (branch.status !== 'ACTIVE_HEALTHY' || parent.status !== 'ACTIVE_HEALTHY')
    throw new HTTPException(409, { message: 'Wait for both databases to be ready.' })
  return { b, branch, parent }
}
async function operation<T>(ref: string, fn: (tx: TransactionSql) => Promise<T>) {
  return sql.begin(async (tx) => {
    const [lock] =
      await tx`select pg_try_advisory_xact_lock(hashtextextended(${ref},714061)) as acquired`
    if (!lock.acquired)
      throw new HTTPException(409, {
        message: 'Another branch operation is running. Wait and retry.',
      })
    return fn(tx)
  })
}
projectBranches.get('/v1/projects/:ref/branches', authenticate, async (c) => {
  const p = await access(c, c.req.param('ref'))
  const rows = await sql<
    Branch[]
  >`select b.*,p.status from openstead.project_branches b join openstead.projects p on p.ref=b.project_ref where b.parent_project_ref=${p.ref} and p.status<>'REMOVED' order by b.created_at`
  return c.json([
    {
      id: p.ref,
      name: 'main',
      project_ref: p.ref,
      parent_project_ref: p.ref,
      is_default: true,
      persistent: true,
      with_data: true,
      status: p.status === 'ACTIVE_HEALTHY' ? 'MIGRATIONS_PASSED' : 'CREATING_PROJECT',
      preview_project_status: p.status,
      created_at: p.created_at.toISOString(),
      updated_at: (p.updated_at ?? p.created_at).toISOString(),
    },
    ...rows.map(present),
  ])
})
projectBranches.get('/v1/branches/:id', authenticate, async (c) => {
  const p = await access(c, c.req.param('id'))
  return c.json({
    ref: p.ref,
    postgres_version: p.postgres_version ?? '17',
    postgres_engine: 'postgres',
    release_channel: 'ga',
    status: p.status,
    db_host: '127.0.0.1',
    db_port: p.db_port ?? 5432,
  })
})
projectBranches.post('/v1/projects/:ref/branches', authenticate, async (c) => {
  const p = await access(c, c.req.param('ref'), true)
  const body = z
    .object({
      branch_name: name,
      git_branch: name.optional(),
      persistent: z.boolean().default(false),
      with_data: z.boolean().default(false),
      is_default: z.literal(false).optional(),
      region: z.literal('local').optional(),
      desired_instance_size: z.enum(['nano', 'micro']).optional(),
    })
    .strict()
    .parse(await c.req.json())
  if (p.status !== 'ACTIVE_HEALTHY' || p.high_availability)
    throw new HTTPException(409, {
      message: 'Select an active primary project before creating a branch.',
    })
  return operation(p.ref, async () => {
    const snapshot = await branchSnapshot(p, body.with_data, true)
    if (Buffer.byteLength(snapshot) > 48000)
      throw new HTTPException(413, {
        message: 'This snapshot exceeds the development branch limit.',
      })
    const baseline = branchFingerprint(await branchSnapshot(p))
    const created = await createProject(
      c,
      {
        organization_slug: p.slug,
        name: body.branch_name.padEnd(3, '-'),
        db_pass: randomToken(),
        cloud_provider: 'AWS',
        db_region: 'local',
        db_sql: snapshot,
        desired_instance_size: body.desired_instance_size,
      },
      {
        parent: p.ref,
        name: body.branch_name,
        gitBranch: body.git_branch,
        persistent: body.persistent,
        withData: body.with_data,
        baseline,
      }
    )
    return c.json(present(await record(created.ref)), 201)
  })
})
projectBranches.patch('/v1/branches/:id', authenticate, async (c) => {
  const row = await record(c.req.param('id'))
  await access(c, row.project_ref, true)
  await access(c, row.parent_project_ref, true)
  const body = z
    .object({
      branch_name: name.optional(),
      git_branch: name.optional(),
      persistent: z.boolean().optional(),
      request_review: z.boolean().optional(),
    })
    .strict()
    .parse(await c.req.json())
  return operation(row.parent_project_ref, async (tx) => {
    if (
      body.branch_name &&
      (
        await tx`select 1 from openstead.project_branches where parent_project_ref=${row.parent_project_ref} and name=${body.branch_name} and project_ref<>${row.project_ref}`
      ).length
    )
      throw new HTTPException(409, { message: 'A branch with this name already exists.' })
    const [updated] = await tx<
      Branch[]
    >`update openstead.project_branches set name=${body.branch_name ?? row.name},git_branch=${body.git_branch ?? row.git_branch},persistent=${body.persistent ?? row.persistent},review_requested_at=${body.request_review === undefined ? row.review_requested_at : body.request_review ? new Date() : null},updated_at=now() where project_ref=${row.project_ref} returning *`
    if (body.branch_name)
      await tx`update openstead.projects set name=${body.branch_name.padEnd(3, '-')} where ref=${row.project_ref}`
    return c.json(present({ ...updated, status: row.status }))
  })
})
projectBranches.get('/v1/branches/:id/diff', authenticate, async (c) => {
  const { branch, parent } = await context(c)
  return c.text(await branchDiff(parent, branch))
})
projectBranches.post('/v1/branches/:id/merge', authenticate, async (c) => {
  const { b, branch, parent } = await context(c)
  z.object({
    migration_version: z
      .string()
      .regex(/^\d{1,20}$/)
      .optional(),
  })
    .strict()
    .parse(await c.req.json())
  return operation(parent.ref, async (tx) => {
    const before = branchFingerprint(await branchSnapshot(parent))
    const [current] =
      await tx`select baseline from openstead.project_branches where project_ref=${branch.ref}`
    if (!current.baseline || current.baseline !== before)
      throw new HTTPException(409, {
        message: 'The main schema changed. Reset the branch before merging.',
      })
    const sourceBefore = branchFingerprint(await branchSnapshot(branch)),
      diff = await branchDiff(parent, branch)
    if (
      sourceBefore !== branchFingerprint(await branchSnapshot(branch)) ||
      before !== branchFingerprint(await branchSnapshot(parent))
    )
      throw new HTTPException(409, {
        message: 'The schema changed during comparison. Review and retry.',
      })
    const plan = await planTableQuery(diff || 'select 1'),
      db = branchDatabase(parent)
    try {
      await db.begin(async (target) => {
        await target`select pg_advisory_xact_lock(714061)`
        for (const item of plan.statements) {
          if (item.eventTrigger)
            throw new HTTPException(400, { message: 'Apply event trigger changes separately.' })
          await target.unsafe(item.sql, [], { prepare: true })
        }
        if (diff.trim()) {
          await target`create schema if not exists supabase_migrations`
          await target`create table if not exists supabase_migrations.schema_migrations(version text primary key,statements text[],name text,checksum text)`
          await target`alter table supabase_migrations.schema_migrations add column if not exists checksum text`
          await target`insert into supabase_migrations.schema_migrations(version,statements,name,checksum) values(${Date.now().toString()},${[diff]},${'merge_' + b.name},${branchFingerprint(diff)})`
          const source = branchDatabase(branch)
          try {
            const history =
              await target`select version,statements,name,checksum from supabase_migrations.schema_migrations order by version`
            await source.begin(async (ledger) => {
              await ledger`create schema if not exists supabase_migrations`
              await ledger`create table if not exists supabase_migrations.schema_migrations(version text primary key,statements text[],name text,checksum text)`
              await ledger`alter table supabase_migrations.schema_migrations add column if not exists checksum text`
              for (const row of history) {
                const [existing] =
                  await ledger`select checksum from supabase_migrations.schema_migrations where version=${row.version}`
                if (existing && existing.checksum !== row.checksum)
                  throw new HTTPException(409, {
                    message: 'Migration histories conflict. Reset the branch before merging.',
                  })
                if (!existing)
                  await ledger`insert into supabase_migrations.schema_migrations(version,statements,name,checksum) values(${row.version},${row.statements},${row.name},${row.checksum})`
              }
            })
          } finally {
            await source.end()
          }
        }
        await target`notify pgrst,'reload schema'`
      })
    } finally {
      await db.end()
    }
    await tx`update openstead.project_branches set baseline=${branchFingerprint(await branchSnapshot(parent))},review_requested_at=null,updated_at=now() where project_ref=${branch.ref}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${parent.organization_id},'branch.merged',${tx.json({ branch_ref: branch.ref, parent_ref: parent.ref })})`
    return c.json({ workflow_run_id: null })
  })
})
projectBranches.post('/v1/branches/:id/reset', authenticate, async (c) => {
  const { branch, parent } = await context(c)
  return operation(parent.ref, async (tx) => {
    const before = branchFingerprint(await branchSnapshot(parent)),
      diff = await branchDiff(branch, parent)
    const plan = await planTableQuery(diff || 'select 1'),
      db = branchDatabase(branch),
      source = branchDatabase(parent)
    try {
      const [exists] =
        await source`select to_regclass('supabase_migrations.schema_migrations') is not null as present`
      const ledger = exists.present
        ? await source`select to_jsonb(m) as m from supabase_migrations.schema_migrations m order by version`
        : []
      if (before !== branchFingerprint(await branchSnapshot(parent)))
        throw new HTTPException(409, { message: 'The main schema changed. Retry the reset.' })
      await db.begin(async (target) => {
        await target`select pg_advisory_xact_lock(714061)`
        for (const item of plan.statements) {
          if (item.eventTrigger)
            throw new HTTPException(400, { message: 'Apply event trigger changes separately.' })
          await target.unsafe(item.sql, [], { prepare: true })
        }
        const schemas = await branchSchemas(parent)
        const tables =
          await target`select n.nspname,c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname=any(${schemas}) and c.relkind in ('r','p') and not c.relispartition and not exists(select 1 from pg_depend d where d.classid='pg_class'::regclass and d.objid=c.oid and d.deptype='e')`
        if (tables.length) {
          let identifiers = target`${target(tables[0].nspname)}.${target(tables[0].relname)}`
          for (const r of tables.slice(1))
            identifiers = target`${identifiers},${target(r.nspname)}.${target(r.relname)}`
          await target`truncate table ${identifiers} restart identity`
        }
        await target`create schema if not exists supabase_migrations`
        await target`create table if not exists supabase_migrations.schema_migrations(version text primary key,statements text[],name text,checksum text)`
        await target`alter table supabase_migrations.schema_migrations add column if not exists checksum text`
        await target`delete from supabase_migrations.schema_migrations`
        for (const { m } of ledger) {
          const r = z
            .object({
              version: z.string(),
              statements: z.array(z.string()).nullable(),
              name: z.string().nullable().optional(),
              checksum: z.string().nullable().optional(),
            })
            .parse(m)
          await target`insert into supabase_migrations.schema_migrations(version,statements,name,checksum) values(${r.version},${r.statements},${r.name ?? null},${r.checksum ?? null})`
        }
        await target`notify pgrst,'reload schema'`
      })
    } finally {
      await db.end()
      await source.end()
    }
    await tx`update openstead.project_branches set baseline=${before},review_requested_at=null,updated_at=now() where project_ref=${branch.ref}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${parent.organization_id},'branch.reset',${tx.json({ branch_ref: branch.ref })})`
    return c.json({ workflow_run_id: null })
  })
})
projectBranches.post('/v1/branches/:id/push', authenticate, async (c) => {
  const { branch, parent } = await context(c)
  return operation(parent.ref, async (control) => {
    const source = branchDatabase(parent),
      target = branchDatabase(branch)
    try {
      const before = branchFingerprint(await branchSnapshot(parent))
      const [exists] =
        await source`select to_regclass('supabase_migrations.schema_migrations') is not null as present`
      const rows = exists.present
        ? await source`select to_jsonb(m) as migration from supabase_migrations.schema_migrations m order by version limit 1001`
        : []
      if (rows.length > 1000)
        throw new HTTPException(413, { message: 'Reduce migration history before rebasing.' })
      await target.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(714061)`
        await tx`create schema if not exists supabase_migrations`
        await tx`create table if not exists supabase_migrations.schema_migrations(version text primary key,statements text[],name text,checksum text)`
        await tx`alter table supabase_migrations.schema_migrations add column if not exists checksum text`
        for (const row of rows) {
          const migration = z
            .object({
              version: z.string(),
              statements: z.array(z.string()),
              name: z.string().nullable().optional(),
              checksum: z.string().nullable().optional(),
            })
            .parse(row.migration)
          const [existing] =
            await tx`select statements,checksum from supabase_migrations.schema_migrations where version=${migration.version}`
          if (existing) {
            if (JSON.stringify(existing.statements) !== JSON.stringify(migration.statements))
              throw new HTTPException(409, {
                message:
                  'Migration histories conflict. Resolve the conflicting migration before rebasing.',
              })
            continue
          }
          for (const statement of migration.statements) {
            const plan = await planTableQuery(statement, 'editor')
            for (const item of plan.statements) {
              if (item.eventTrigger)
                throw new HTTPException(400, { message: 'Apply event trigger changes separately.' })
              await tx.unsafe(item.sql, [], { prepare: true })
            }
          }
          await tx`insert into supabase_migrations.schema_migrations(version,statements,name,checksum) values(${migration.version},${migration.statements},${migration.name ?? null},${migration.checksum ?? null})`
        }
        if (before !== branchFingerprint(await branchSnapshot(parent)))
          throw new HTTPException(409, { message: 'The main schema changed during rebase. Retry.' })
        await tx`notify pgrst,'reload schema'`
      })
      await control`update openstead.project_branches set baseline=${before},updated_at=now() where project_ref=${branch.ref}`
      await control`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${parent.organization_id},'branch.rebased',${control.json({ branch_ref: branch.ref })})`
      return c.json({ workflow_run_id: null })
    } finally {
      await source.end()
      await target.end()
    }
  })
})
projectBranches.delete('/v1/branches/:id', authenticate, async (c) => {
  const row = await record(c.req.param('id'))
  await access(c, row.project_ref, true)
  await access(c, row.parent_project_ref, true)
  return operation(row.parent_project_ref, async (tx) => {
    const { projectLifecycle } = await import('./project-lifecycle.ts')
    const response = await projectLifecycle.request('http://localhost/' + row.project_ref, {
      method: 'DELETE',
      headers: c.req.raw.headers,
    })
    if (response.ok)
      await tx`delete from openstead.project_branches where project_ref=${row.project_ref}`
    return response
  })
})
