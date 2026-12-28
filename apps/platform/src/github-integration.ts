import { Hono } from 'hono'
import { githubBranchEvent } from './github-branch-events.ts'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, randomToken, tokenHash, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { config } from './config.ts'
import {
  githubSettings,
  githubRequest,
  githubTokenExchange,
  githubUser,
  githubInstallations,
  githubRepositories,
  githubRepository,
  sealGitHubToken,
  openGitHubToken,
  validGitHubSignature,
} from './github-client.ts'
export const githubIntegration = new Hono<Env>()
const prefix = '/platform/integrations/github'
githubIntegration.use(prefix + '/*', authenticate)
githubIntegration.use(prefix + '/*', async (c, next) => {
  if (c.get('authKind') !== 'session')
    throw new HTTPException(403, { message: 'Sign in to manage your GitHub integration.' })
  await next()
})
type Authorization = {
  id: number
  user_id: string
  sender_id: number
  username: string
  access_encrypted: string
  refresh_encrypted: string | null
  expires_at: Date | null
  refresh_expires_at: Date | null
}
async function authorization(userId: string) {
  const [row] = await sql<
    Authorization[]
  >`select * from openstead.github_authorizations where user_id=${userId}`
  if (!row) throw new HTTPException(404, { message: 'GitHub is not connected.' })
  if (row.expires_at && row.expires_at.getTime() < Date.now() + 60000) {
    if (
      !row.refresh_encrypted ||
      !row.refresh_expires_at ||
      row.refresh_expires_at.getTime() < Date.now()
    )
      throw new HTTPException(401, { message: 'Reconnect GitHub to continue.' })
    const token = await githubTokenExchange({
      grant_type: 'refresh_token',
      refresh_token: openGitHubToken(row.refresh_encrypted),
    })
    row.access_encrypted = sealGitHubToken(token.access_token)
    await sql`update openstead.github_authorizations set access_encrypted=${row.access_encrypted},refresh_encrypted=${token.refresh_token ? sealGitHubToken(token.refresh_token) : row.refresh_encrypted},expires_at=${token.expires_in ? new Date(Date.now() + token.expires_in * 1000) : null},refresh_expires_at=${token.refresh_token_expires_in ? new Date(Date.now() + token.refresh_token_expires_in * 1000) : row.refresh_expires_at} where id=${row.id}`
  }
  return { ...row, token: openGitHubToken(row.access_encrypted) }
}
export async function repositories(userId: string) {
  const auth = await authorization(userId),
    result: { id: number; name: string; installation_id: number; default_branch: string }[] = []
  for (let page = 1; page <= 10; page++) {
    const installations = githubInstallations.parse(
      await githubRequest(`/user/installations?per_page=100&page=${page}`, auth.token)
    ).installations
    for (const installation of installations) {
      if (
        installation.app_slug !== githubSettings.OPENSTEAD_GITHUB_APP_SLUG ||
        installation.suspended_at
      )
        continue
      for (let repoPage = 1; repoPage <= 100; repoPage++) {
        const repos = githubRepositories.parse(
          await githubRequest(
            `/user/installations/${installation.id}/repositories?per_page=100&page=${repoPage}`,
            auth.token
          )
        ).repositories
        result.push(
          ...repos.map((repo) => ({
            id: repo.id,
            name: repo.full_name,
            installation_id: installation.id,
            default_branch: repo.default_branch,
          }))
        )
        if (repos.length < 100) break
        if (repoPage === 100)
          throw new HTTPException(422, {
            message:
              'Restrict the GitHub App installation to the repositories you want to connect.',
          })
      }
    }
    if (installations.length < 100) break
  }
  return { auth, repositories: result }
}
githubIntegration.get(prefix + '/configuration', async (c) => {
  if (!githubSettings.OPENSTEAD_GITHUB_CLIENT_ID || !githubSettings.OPENSTEAD_GITHUB_CLIENT_SECRET)
    throw new HTTPException(503, {
      message: 'Configure the Openstead GitHub App credentials to enable repository integration.',
    })
  const state = randomToken()
  await sql`delete from openstead.github_oauth_states where expires_at<now()`
  await sql`insert into openstead.github_oauth_states(hash,user_id,expires_at) values(${tokenHash(state)},${c.get('account').id},now()+interval '10 minutes')`
  const callback = new URL('/integrations/github/authorize', config.SITE_URL).href
  return c.json({
    state,
    authorize_url: `https://github.com/login/oauth/authorize?${new URLSearchParams({ client_id: githubSettings.OPENSTEAD_GITHUB_CLIENT_ID, state, redirect_uri: callback })}`,
    install_url: `https://github.com/apps/${githubSettings.OPENSTEAD_GITHUB_APP_SLUG}/installations/new`,
  })
})
githubIntegration.get(prefix + '/authorization', async (c) => {
  const row = await authorization(c.get('account').id)
  return c.json({
    id: Number(row.id),
    user_id: Number(row.sender_id),
    sender_id: Number(row.sender_id),
  })
})
githubIntegration.post(prefix + '/authorization', async (c) => {
  const body = z
    .object({ code: z.string().min(1).max(1000), state: z.string().min(32).max(100) })
    .strict()
    .parse(await c.req.json())
  const states =
    await sql`delete from openstead.github_oauth_states where hash=${tokenHash(body.state)} and user_id=${c.get('account').id} and expires_at>now() returning hash`
  if (!states.length)
    throw new HTTPException(400, {
      message: 'GitHub authorization state expired or does not match this account.',
    })
  const tokens = await githubTokenExchange({
    code: body.code,
    redirect_uri: new URL('/integrations/github/authorize', config.SITE_URL).href,
  })
  const user = githubUser.parse(await githubRequest('/user', tokens.access_token))
  await sql`insert into openstead.github_authorizations(user_id,sender_id,username,access_encrypted,refresh_encrypted,expires_at,refresh_expires_at) values(${c.get('account').id},${user.id},${user.login},${sealGitHubToken(tokens.access_token)},${tokens.refresh_token ? sealGitHubToken(tokens.refresh_token) : null},${tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000) : null},${tokens.refresh_token_expires_in ? new Date(Date.now() + tokens.refresh_token_expires_in * 1000) : null}) on conflict(user_id) do update set sender_id=excluded.sender_id,username=excluded.username,access_encrypted=excluded.access_encrypted,refresh_encrypted=excluded.refresh_encrypted,expires_at=excluded.expires_at,refresh_expires_at=excluded.refresh_expires_at`
  return c.body(null, 201)
})
githubIntegration.delete(prefix + '/authorization', async (c) => {
  const [row] = await sql<
    Authorization[]
  >`select * from openstead.github_authorizations where user_id=${c.get('account').id}`
  if (row) {
    const [connection] =
      await sql`select 1 from openstead.github_connections where authorization_id=${row.id} limit 1`
    if (connection)
      throw new HTTPException(409, {
        message: 'Disconnect your projects before removing GitHub authorization.',
      })
    await sql`delete from openstead.github_authorizations where id=${row.id}`
  }
  return c.body(null, 200)
})
githubIntegration.get(prefix + '/repositories', async (c) =>
  c.json({
    repositories: (await repositories(c.get('account').id)).repositories,
    partial_response_due_to_sso: false,
  })
)
githubIntegration.get(
  prefix + '/repositories/:repository_id/branches/:branch_name{.+}',
  async (c) => {
    const id = z.coerce.number().int().positive().parse(c.req.param('repository_id')),
      branch = z.string().min(1).max(250).parse(c.req.param('branch_name'))
    const { auth, repositories: repos } = await repositories(c.get('account').id),
      repo = repos.find((r) => r.id === id)
    if (!repo)
      throw new HTTPException(404, {
        message: 'Repository not found in your Openstead GitHub installation.',
      })
    const result = z
      .object({ name: z.string() })
      .parse(
        await githubRequest(
          `/repos/${repo.name}/branches/${encodeURIComponent(branch)}`,
          auth.token
        )
      )
    return c.json(result)
  }
)
const connectionBody = z.object({
  workdir: z
    .string()
    .max(200)
    .default('')
    .transform((value) => (value === '.' ? '' : value))
    .refine(
      (value) =>
        !value.startsWith('/') &&
        !value.includes('\\') &&
        value.split('/').every((part) => part !== '.' && part !== '..'),
      'Use a relative working directory.'
    ),
  supabase_changes_only: z.boolean().default(true),
  branch_limit: z.number().int().min(1).max(100).default(10),
  new_branch_per_pr: z.boolean().default(false),
})
async function projectPermission(userId: string, ref: string, mfa: boolean | undefined) {
  const p = await projectAccess(userId, ref)
  if (!['owner', 'administrator'].includes(p.role))
    throw new HTTPException(403, {
      message: 'Only an organization owner or administrator can manage project integrations.',
    })
  if (p.mfa_enforced && !mfa)
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  return p
}
githubIntegration.get(prefix + '/connections', async (c) => {
  const org = z.coerce.number().int().positive().parse(c.req.query('organization_id'))
  const [membership] =
    await sql`select m.role,o.mfa_enforced from openstead.memberships m join openstead.organizations o on o.id=m.organization_id where m.user_id=${c.get('account').id} and m.organization_id=${org}`
  if (!membership) throw new HTTPException(404, { message: 'Organization not found.' })
  if (membership.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  const rows =
    await sql`select g.*,p.name as project_name,a.username,a.sender_id from openstead.github_connections g join openstead.projects p on p.ref=g.project_ref join openstead.github_authorizations a on a.id=g.authorization_id where p.organization_id=${org}`
  return c.json({
    connections: rows.map((r) => ({
      ...r,
      id: Number(r.id),
      installation_id: Number(r.installation_id),
      inserted_at: r.inserted_at.toISOString(),
      updated_at: r.updated_at.toISOString(),
      project: { id: 0, ref: r.project_ref, name: r.project_name },
      repository: { id: Number(r.repository_id), name: r.repository_name },
      user: { id: Number(r.sender_id), username: r.username, primary_email: null },
    })),
  })
})
githubIntegration.post(prefix + '/connections', async (c) => {
  const body = connectionBody
    .extend({
      project_ref: z.string().regex(/^[a-f0-9]{20}$/),
      installation_id: z.number().int().positive(),
      repository_id: z.number().int().positive(),
    })
    .strict()
    .parse(await c.req.json())
  await projectPermission(c.get('account').id, body.project_ref, c.get('mfaVerified'))
  const { auth, repositories: repos } = await repositories(c.get('account').id),
    repo = repos.find(
      (r) => r.id === body.repository_id && r.installation_id === body.installation_id
    )
  if (!repo)
    throw new HTTPException(404, {
      message: 'Install the Openstead GitHub App on this repository first.',
    })
  const [row] =
    await sql`insert into openstead.github_connections(project_ref,authorization_id,installation_id,repository_id,repository_name,default_branch,workdir,supabase_changes_only,branch_limit,new_branch_per_pr) values(${body.project_ref},${auth.id},${body.installation_id},${body.repository_id},${repo.name},${repo.default_branch},${body.workdir},${body.supabase_changes_only},${body.branch_limit},${body.new_branch_per_pr}) on conflict(project_ref) do nothing returning *`
  if (!row)
    throw new HTTPException(409, { message: 'This project already has a GitHub connection.' })
  return c.json(row, 201)
})
githubIntegration.patch(prefix + '/connections/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id')),
    body = connectionBody
      .partial()
      .strict()
      .parse(await c.req.json())
  const [row] = await sql`select * from openstead.github_connections where id=${id}`
  if (!row) throw new HTTPException(404, { message: 'Connection not found.' })
  await projectPermission(c.get('account').id, row.project_ref, c.get('mfaVerified'))
  const [updated] =
    await sql`update openstead.github_connections set ${sql(body)},updated_at=now() where id=${id} returning *`
  return c.json(updated)
})
githubIntegration.delete(prefix + '/connections/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'))
  const [row] = await sql`select * from openstead.github_connections where id=${id}`
  if (!row) throw new HTTPException(404, { message: 'Connection not found.' })
  await projectPermission(c.get('account').id, row.project_ref, c.get('mfaVerified'))
  await sql`delete from openstead.github_connections where id=${id}`
  return c.body(null, 200)
})
githubIntegration.post('/integrations/github/webhook', async (c) => {
  if (!githubSettings.OPENSTEAD_GITHUB_WEBHOOK_SECRET)
    throw new HTTPException(503, { message: 'GitHub webhook verification is not configured.' })
  const bytes = new Uint8Array(await c.req.arrayBuffer())
  if (bytes.length > 1000000)
    throw new HTTPException(413, { message: 'Webhook payload is too large.' })
  if (
    !validGitHubSignature(
      bytes,
      c.req.header('x-hub-signature-256'),
      githubSettings.OPENSTEAD_GITHUB_WEBHOOK_SECRET
    )
  )
    throw new HTTPException(401, { message: 'Invalid GitHub webhook signature.' })
  const delivery = z.string().uuid().parse(c.req.header('x-github-delivery')),
    event = z
      .string()
      .regex(/^[a-z_]{1,80}$/)
      .parse(c.req.header('x-github-event')),
    payload = z.record(z.unknown()).parse(JSON.parse(new TextDecoder().decode(bytes)))
  const inserted = await sql.begin(async (tx) => {
    const rows =
      await tx`insert into openstead.github_webhook_deliveries(id,event,payload) values(${delivery},${event},${tx.json(payload)}) on conflict(id) do nothing returning id`
    if (!rows.length) return rows
    const branchEvent = githubBranchEvent(event, payload)
    if (branchEvent?.kind === 'production') {
      await tx`insert into openstead.deploy_releases(application_id,commit_sha,environment,delivery_id)
        select a.id,${branchEvent.sha},'Production',${delivery} from openstead.deploy_applications a
        where a.installation_id=${branchEvent.installationId} and a.repository_id=${branchEvent.repositoryId}
          and a.branch=${branchEvent.branch} and a.github_connected and a.authorization_id is not null
        on conflict(application_id,delivery_id) do nothing`
    }
    if (branchEvent && branchEvent.kind !== 'production') {
      const connections =
        await tx`select * from openstead.github_connections where installation_id=${branchEvent.installationId} and repository_id=${branchEvent.repositoryId} and new_branch_per_pr`
      for (const connection of connections) {
        if (branchEvent.base !== connection.default_branch) continue
        await tx`update openstead.github_branch_jobs set status='superseded',updated_at=now() where connection_id=${connection.id} and pr_number=${branchEvent.pr} and status in ('pending','waiting')`
        await tx`insert into openstead.github_branch_jobs(delivery_id,connection_id,commit_sha,pr_number,branch_name,action) values(${delivery},${connection.id},${branchEvent.sha},${branchEvent.pr},${branchEvent.branch},${branchEvent.kind}) on conflict do nothing`
      }
    }
    const installation = z
      .object({ id: z.number().int().positive() })
      .safeParse(payload.installation)
    if (installation.success) {
      if (event === 'installation' && payload.action === 'deleted') {
        await tx`delete from openstead.github_connections where installation_id=${installation.data.id}`
        await tx`update openstead.deploy_applications set github_connected=false where installation_id=${installation.data.id}`
      }
      if (event === 'installation_repositories' && payload.action === 'removed') {
        const removed = z
          .array(z.object({ id: z.number().int().positive() }))
          .parse(payload.repositories_removed)
        if (removed.length) {
          await tx`delete from openstead.github_connections where installation_id=${installation.data.id} and repository_id in ${tx(removed.map((r) => r.id))}`
          await tx`update openstead.deploy_applications set github_connected=false where installation_id=${installation.data.id} and repository_id in ${tx(removed.map((r) => r.id))}`
        }
      }
      if (event === 'repository' && payload.action === 'renamed') {
        const repo = githubRepository.parse(payload.repository)
        await tx`update openstead.github_connections set repository_name=${repo.full_name},default_branch=${repo.default_branch},updated_at=now() where installation_id=${installation.data.id} and repository_id=${repo.id}`
      }
    }
    return rows
  })
  return c.json({ accepted: true, duplicate: inserted.length === 0 }, 202)
})

githubIntegration.get(prefix + '/capabilities', async (c) =>
  c.json({ production_sync: false, preview_branches: true })
)
githubIntegration.get(prefix + '/repositories/:repository_id/branches', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('repository_id'))
  const { auth, repositories: repos } = await repositories(c.get('account').id),
    repo = repos.find((r) => r.id === id)
  if (!repo)
    throw new HTTPException(404, {
      message: 'Repository not found in your Openstead GitHub installation.',
    })
  const branches: { name: string }[] = []
  for (let page = 1; page <= 100; page++) {
    const rows = z
      .array(z.object({ name: z.string() }))
      .parse(
        await githubRequest(`/repos/${repo.name}/branches?per_page=100&page=${page}`, auth.token)
      )
    branches.push(...rows)
    if (rows.length < 100) break
    if (page === 100)
      throw new HTTPException(422, {
        message:
          'This repository has too many branches to list. Verify the branch by name instead.',
      })
  }
  return c.json({ branches })
})
githubIntegration.get(prefix + '/connections/:id/config', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'))
  const [row] = await sql`select * from openstead.github_connections where id=${id}`
  if (!row) throw new HTTPException(404, { message: 'Connection not found.' })
  const p = await projectAccess(c.get('account').id, row.project_ref)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  const auth = await authorization(c.get('account').id),
    ref = z
      .string()
      .min(1)
      .max(250)
      .parse(c.req.query('ref') ?? row.default_branch)
  const path = [row.workdir, 'openstead', 'config.toml'].filter(Boolean).join('/')
  const file = z
    .object({
      type: z.literal('file'),
      encoding: z.literal('base64'),
      size: z.number().max(500000),
      content: z.string(),
      sha: z.string(),
    })
    .parse(
      await githubRequest(
        `/repos/${row.repository_name}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`,
        auth.token
      )
    )
  const { parse } = await import('smol-toml')
  return c.json({
    path,
    ref,
    sha: file.sha,
    config: parse(Buffer.from(file.content, 'base64').toString('utf8')),
  })
})
