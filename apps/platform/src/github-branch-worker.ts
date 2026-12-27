import { runtimeProjectScope } from './runtime-project-scope.ts'
import { Hono } from 'hono'
import { z } from 'zod'
import { sql } from './database.ts'
import { githubRequest, openGitHubToken } from './github-client.ts'
import { createProject } from './projects.ts'
import { branchSnapshot, branchFingerprint, branchDatabase } from './project-branch-runtime.ts'
import { removeProjectRuntime, type RuntimeProject } from './project-runtime.ts'
import { planTableQuery } from './table-query-plan.ts'
import { randomToken, type Env } from './security.ts'
import { createHash } from 'node:crypto'

let running = false
export async function runGitHubBranches() {
  if (running) return
  running = true
  const lock = await sql.reserve()
  try {
    const [held] = await lock`select pg_try_advisory_lock(714067) as acquired`
    if (!held.acquired) return
    try {
      const jobs =
        await sql`select j.* from openstead.github_branch_jobs j left join openstead.github_connections c on c.id=j.connection_id where j.status in ('pending','waiting') and j.attempts<5 and (c.project_ref is null or ${runtimeProjectScope('c.project_ref')}) and (j.project_ref is null or ${runtimeProjectScope('j.project_ref')}) order by j.created_at limit 1`
      for (const job of jobs) {
        try {
          const [connection] =
            await sql`select c.*,a.user_id,a.access_encrypted,a.expires_at,u.email,m.role,o.slug,o.mfa_enforced from openstead.github_connections c join openstead.github_authorizations a on a.id=c.authorization_id join auth.users u on u.id=a.user_id join openstead.projects p on p.ref=c.project_ref join openstead.organizations o on o.id=p.organization_id join openstead.memberships m on m.organization_id=p.organization_id and m.user_id=u.id where c.id=${job.connection_id} and c.new_branch_per_pr and m.role in ('owner','administrator') and u.deleted_at is null and u.email_confirmed_at is not null and (u.banned_until is null or u.banned_until<now())`
          if (
            !connection ||
            connection.mfa_enforced ||
            (connection.expires_at && connection.expires_at < Date.now())
          )
            throw Error('Reconnect or reauthorize the project integration.')
          const [parent] = await sql<
            RuntimeProject[]
          >`select * from openstead.projects where ref=${connection.project_ref} and status='ACTIVE_HEALTHY'`
          if (!parent) throw Error('The main project is not ready.')
          const branchName = 'github-pr-' + job.pr_number
          const [existing] =
            await sql`select b.project_ref,p.status,b.github_connection_id,b.github_pr_number from openstead.project_branches b join openstead.projects p on p.ref=b.project_ref where b.parent_project_ref=${parent.ref} and b.name=${branchName} and p.status<>'REMOVED'`
          if (
            existing &&
            (Number(existing.github_connection_id) !== Number(connection.id) ||
              existing.github_pr_number !== job.pr_number)
          )
            throw Error('A manually managed branch already uses this name.')
          if (existing && job.project_ref && existing.project_ref !== job.project_ref)
            throw Error('The branch reservation changed.')
          const newer =
            await sql`select 1 from openstead.github_branch_jobs where connection_id=${job.connection_id} and pr_number=${job.pr_number} and id<>${job.id} and created_at>${job.created_at} limit 1`
          if (newer.length) {
            await sql`update openstead.github_branch_jobs set status='superseded' where id=${job.id}`
            continue
          }
          if (job.action === 'delete') {
            if (existing) {
              await removeProjectRuntime(existing.project_ref)
              await sql.begin(async (tx) => {
                await tx`update openstead.projects set status='REMOVED',runtime_secrets=null,db_port=null,rest_port=null where ref=${existing.project_ref}`
                await tx`delete from openstead.project_branches where project_ref=${existing.project_ref}`
              })
            }
          } else if (!existing) {
            const [{ count }] =
              await sql`select count(*)::int as count from openstead.project_branches b join openstead.projects p on p.ref=b.project_ref where b.parent_project_ref=${parent.ref} and p.status<>'REMOVED'`
            if (count >= connection.branch_limit)
              throw Error('The configured branch limit was reached.')
            const snapshot = await branchSnapshot(parent, false, true)
            if (Buffer.byteLength(snapshot) > 48000)
              throw Error('The branch snapshot exceeds the development limit.')
            const internal = new Hono<Env>()
            internal.post('/', async (c) => {
              c.set('account', { id: connection.user_id, email: connection.email })
              const created = await createProject(
                c,
                {
                  organization_slug: connection.slug,
                  name: branchName,
                  cloud_provider: 'AWS',
                  db_region: 'local',
                  db_pass: randomToken(),
                  db_sql: snapshot,
                },
                {
                  parent: parent.ref,
                  name: branchName,
                  gitBranch: job.branch_name,
                  persistent: false,
                  withData: false,
                  baseline: branchFingerprint(await branchSnapshot(parent)),
                }
              )
              await sql`update openstead.project_branches set github_connection_id=${connection.id},github_pr_number=${job.pr_number} where project_ref=${created.ref}`
              return c.json(created)
            })
            const response = await internal.request('http://internal/', { method: 'POST' })
            if (!response.ok) throw Error('Branch reservation failed.')
            await sql`update openstead.github_branch_jobs set project_ref=${(await response.json()).ref},status='waiting',updated_at=now() where id=${job.id}`
            continue
          } else {
            if (existing.status === 'COMING_UP') continue
            if (existing.status !== 'ACTIVE_HEALTHY')
              throw Error('The preview runtime is not healthy.')
            const token = openGitHubToken(connection.access_encrypted)
            const pull = z
              .object({
                state: z.string(),
                head: z.object({ sha: z.string(), repo: z.object({ id: z.number() }).nullable() }),
                base: z.object({ ref: z.string() }),
              })
              .parse(
                await githubRequest(
                  `/repos/${connection.repository_name}/pulls/${job.pr_number}`,
                  token
                )
              )
            if (
              pull.state !== 'open' ||
              pull.head.sha !== job.commit_sha ||
              pull.head.repo?.id !== Number(connection.repository_id) ||
              pull.base.ref !== connection.default_branch
            ) {
              await sql`update openstead.github_branch_jobs set status='superseded',updated_at=now() where id=${job.id}`
              continue
            }
            const directory = [connection.workdir, 'supabase', 'migrations']
              .filter(Boolean)
              .join('/')
            const files = z
              .array(
                z.object({ type: z.string(), name: z.string(), path: z.string(), size: z.number() })
              )
              .parse(
                await githubRequest(
                  `/repos/${connection.repository_name}/contents/${directory}?ref=${job.commit_sha}`,
                  token
                )
              )
            if (files.length > 1000) throw Error('Too many migration files.')
            const [project] = await sql<
              RuntimeProject[]
            >`select * from openstead.projects where ref=${existing.project_ref}`
            const db = branchDatabase(project)
            try {
              await db.begin(async (tx) => {
                await tx`select pg_advisory_xact_lock(714061)`
                await tx`create schema if not exists supabase_migrations`
                await tx`create table if not exists supabase_migrations.schema_migrations(version text primary key,statements text[],name text,checksum text)`
                await tx`alter table supabase_migrations.schema_migrations add column if not exists checksum text`
                for (const file of files
                  .filter((f) => f.type === 'file' && /^\d+_.+\.sql$/.test(f.name))
                  .sort((a, b) => a.name.localeCompare(b.name))) {
                  if (file.size > 950000) throw Error('Migration exceeds the supported size.')
                  const content = z
                    .object({ encoding: z.literal('base64'), content: z.string() })
                    .parse(
                      await githubRequest(
                        `/repos/${connection.repository_name}/contents/${file.path}?ref=${job.commit_sha}`,
                        token
                      )
                    )
                  const query = Buffer.from(content.content, 'base64').toString('utf8'),
                    version = file.name.split('_')[0],
                    checksum = createHash('sha256')
                      .update(query.replaceAll('\r\n', '\n'))
                      .digest('hex')
                  const [applied] =
                    await tx`select checksum from supabase_migrations.schema_migrations where version=${version}`
                  if (applied) {
                    if (applied.checksum !== checksum) throw Error('Migration history conflicts.')
                    continue
                  }
                  const plan = await planTableQuery(query, 'editor')
                  for (const statement of plan.statements) {
                    if (statement.eventTrigger)
                      throw Error('Event trigger migrations require separate management.')
                    await tx.unsafe(statement.sql, [], { prepare: true })
                  }
                  await tx`insert into supabase_migrations.schema_migrations(version,statements,name,checksum) values(${version},${[query]},${file.name},${checksum})`
                }
                await tx`notify pgrst,'reload schema'`
              })
            } finally {
              await db.end()
            }
          }
          await sql`update openstead.github_branch_jobs set status='succeeded',error=null,updated_at=now() where id=${job.id}`
        } catch {
          await sql`update openstead.github_branch_jobs set attempts=attempts+1,status=case when attempts>=4 then 'failed' else 'pending' end,error='GitHub branch processing failed. Check authorization, migration history and runtime capacity.',updated_at=now() where id=${job.id}`
        }
      }
    } finally {
      await lock`select pg_advisory_unlock(714067)`
    }
  } finally {
    lock.release()
    running = false
  }
}
