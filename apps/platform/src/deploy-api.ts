import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, membership, adminRoles, type Env } from './security.ts'
import { repositories } from './github-integration.ts'
import { githubRequest } from './github-client.ts'
import { entitlements } from './plan-entitlements.ts'

const prefix = '/platform/organizations/:slug/deploy'
export const deployApi = new Hono<Env>()
deployApi.use(prefix + '/*', authenticate)
deployApi.use(prefix + '/*', async (c, next) => {
  if (c.get('authKind') !== 'session')
    throw new HTTPException(403, { message: 'Sign in to manage Deploy.' })
  await next()
})
const input = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9_-]+$/),
    repository_id: z.coerce.number().int().positive(),
    installation_id: z.number().int().positive(),
    branch: z.string().min(1).max(250),
    framework: z.enum(['Next.js', 'React / Vite', 'Node.js', 'Python', 'Go', 'Rust', 'Dockerfile']),
    build: z.string().max(500),
    start: z.string().max(500),
  })
  .strict()

async function listApplications(orgId: number) {
  const applications =
    await sql`select id,name,repository,branch,framework,build_command as build,start_command as start,github_connected from openstead.deploy_applications where organization_id=${orgId} order by created_at desc`
  const releases =
    await sql`select r.* from openstead.deploy_releases r join openstead.deploy_applications a on a.id=r.application_id where a.organization_id=${orgId} order by r.created_at desc`
  return applications.map((app) => ({
    ...app,
    region: 'US East (Northern Virginia)',
    cpu: 'Managed',
    memory: 'Managed',
    domains: [],
    variables: [],
    deployments: releases
      .filter((release) => release.application_id === app.id)
      .map((release) => ({
        id: release.id,
        commit: release.commit_sha,
        environment: release.environment,
        status: release.status,
        created: release.created_at.toISOString(),
        duration: '—',
      })),
  }))
}

deployApi.get(prefix + '/applications', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug')!)
  return c.json({
    applications: await listApplications(org.id),
    plan: org.billing_plan ?? 'free',
    application_limit: entitlements(org.billing_plan).projects,
    execution_enabled: false,
  })
})

deployApi.post(prefix + '/applications', async (c) => {
  const actor = c.get('account').id
  const org = await membership(actor, c.req.param('slug')!, adminRoles)
  const body = input.parse(await c.req.json())
  const { auth, repositories: repos } = await repositories(actor)
  const repository = repos.find(
    (repo) => repo.id === body.repository_id && repo.installation_id === body.installation_id
  )
  if (!repository)
    throw new HTTPException(404, {
      message: 'Install the Openstead GitHub App on this repository first.',
    })
  const commit = z
    .object({ commit: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }) })
    .parse(
      await githubRequest(
        `/repos/${repository.name}/branches/${encodeURIComponent(body.branch)}`,
        auth.token
      )
    )
  await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [member] =
      await tx`select role from openstead.memberships where organization_id=${org.id} and user_id=${actor}`
    if (!member || !adminRoles.some((role) => role === member.role))
      throw new HTTPException(403, { message: 'You cannot import applications.' })
    const [billing] =
      await tx`select plan from openstead.billing_accounts where organization_id=${org.id}`
    const [usage] =
      await tx`select count(*)::int as count from openstead.deploy_applications where organization_id=${org.id}`
    if (usage.count >= entitlements(billing?.plan).projects)
      throw new HTTPException(402, {
        message:
          'The preview application allowance is reached. Manage your organization subscription.',
      })
    const [app] =
      await tx`insert into openstead.deploy_applications(organization_id,authorization_id,installation_id,repository_id,repository,name,branch,framework,build_command,start_command)
    values(${org.id},${auth.id},${repository.installation_id},${repository.id},${repository.name},${body.name},${body.branch},${body.framework},${body.build},${body.start}) on conflict(organization_id,name) do nothing returning id`
    if (!app)
      throw new HTTPException(409, { message: 'An application with this name already exists.' })
    await tx`insert into openstead.deploy_releases(application_id,commit_sha,environment) values(${app.id},${commit.commit.sha},'Production')`
  })
  return c.json({ applications: await listApplications(org.id) }, 201)
})
