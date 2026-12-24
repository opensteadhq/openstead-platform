import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, membership, adminRoles, randomToken, type Env } from './security.ts'
import { config } from './config.ts'
import { projectAccess, projectResponse } from './projects.ts'
import { openRuntimeSecrets, sealRuntimeSecrets } from './project-runtime.ts'
import { vercelExchange, vercelRequest, vercelSettings } from './vercel-client.ts'
type Installation = {
  id: string
  organization_id: number
  configuration_id: string
  team_id: string | null
  owner_id: string
  slug: string
  created_at: Date
  added_by: string
}
type Connection = {
  id: string
  installation_id: string
  project_ref: string
  foreign_project_id: string
  metadata: Record<string, unknown>
  env_sync_targets: string[]
  public_env_var_prefix: string
  api_key_id: string | null
  created_at: Date
  updated_at: Date
}
const root = '/platform/integrations'
const projectSchema = z.object({
  id: z.string().regex(/^prj_[A-Za-z0-9]+$/),
  name: z.string(),
  framework: z.string().nullable().optional(),
  link: z.unknown().optional(),
})
const targetSchema = z
  .array(z.enum(['production', 'preview', 'development']))
  .min(1)
  .max(3)
  .transform((v) => [...new Set(v)])
export const vercelIntegration = new Hono<Env>()
vercelIntegration.use(root + '/*', authenticate)
vercelIntegration.use(root, authenticate)
async function orgAccess(c: Context<Env>, slug: string, write = false) {
  if (c.get('authKind') !== 'session')
    throw new HTTPException(403, { message: 'Sign in to manage integrations.' })
  const o = await membership(c.get('account').id, slug, write ? adminRoles : undefined)
  if (o.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  return o
}
async function installation(c: Context<Env>, id: string, write = false) {
  z.string().uuid().parse(id)
  const [i] = await sql<
    Installation[]
  >`select i.*,o.slug from openstead.vercel_installations i join openstead.organizations o on o.id=i.organization_id where i.id=${id}`
  if (!i) throw new HTTPException(404, { message: 'Vercel installation not found.' })
  await orgAccess(c, i.slug, write)
  return i
}
async function connection(c: Context<Env>, id: string) {
  z.string().uuid().parse(id)
  const [row] = await sql<Connection[]>`select * from openstead.vercel_connections where id=${id}`
  if (!row) throw new HTTPException(404, { message: 'Vercel connection not found.' })
  return { row, i: await installation(c, row.installation_id, true) }
}
function present(row: Connection) {
  return {
    id: row.id,
    organization_integration_id: row.installation_id,
    supabase_project_ref: row.project_ref,
    foreign_project_id: row.foreign_project_id,
    metadata: row.metadata,
    env_sync_targets: row.env_sync_targets,
    public_env_var_prefix: row.public_env_var_prefix,
    inserted_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    added_by: { id: '', username: '', primary_email: '' },
  }
}
async function lists(c: Context<Env>, slug?: string) {
  if (slug) await orgAccess(c, slug)
  const rows = await sql<
    Installation[]
  >`select i.*,o.slug from openstead.vercel_installations i join openstead.organizations o on o.id=i.organization_id join openstead.memberships m on m.organization_id=o.id where m.user_id=${c.get('account').id} and (${slug ?? null}::text is null or o.slug=${slug ?? null})`
  const result = []
  for (const i of rows) {
    await orgAccess(c, i.slug)
    const connections = await sql<
      Connection[]
    >`select * from openstead.vercel_connections where installation_id=${i.id}`
    result.push({
      id: i.id,
      integration: { name: 'Vercel' },
      organization: { slug: i.slug },
      inserted_at: i.created_at.toISOString(),
      updated_at: i.created_at.toISOString(),
      added_by: { id: i.added_by, username: '', primary_email: '' },
      metadata: {
        configuration_id: i.configuration_id,
        account: {
          type: i.team_id ? 'Team' : 'Personal',
          name: i.team_id ?? i.owner_id,
          avatar: '',
          source: 'marketplace',
          owner_id: i.owner_id,
          ...(i.team_id ? { team_id: i.team_id, team_slug: i.team_id } : {}),
        },
      },
      connections: connections.map(present),
    })
  }
  return c.json(result)
}
vercelIntegration.get(root, (c) => lists(c))
vercelIntegration.get(root + '/:slug', (c) => lists(c, c.req.param('slug')))
vercelIntegration.post(root + '/vercel', async (c) => {
  const body = z
    .object({
      code: z.string().min(1).max(2048),
      configuration_id: z.string().regex(/^icfg_[A-Za-z0-9]+$/),
      organization_slug: z.string(),
      metadata: z.record(z.unknown()).optional(),
      source: z.string(),
      teamId: z.string().optional(),
    })
    .strict()
    .parse(await c.req.json())
  const org = await orgAccess(c, body.organization_slug, true)
  const tokens = await vercelExchange({
    grant_type: 'authorization_code',
    code: body.code,
    redirect_uri: new URL('/integrations/vercel/install', config.SITE_URL).href,
  })
  if (
    tokens.installation_id !== body.configuration_id ||
    (body.teamId && body.teamId !== tokens.team_id)
  )
    throw new HTTPException(400, {
      message: 'Vercel installation does not match the authorization.',
    })
  const id = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${body.configuration_id}))`
    const [old] =
      await tx`select id,organization_id from openstead.vercel_installations where configuration_id=${tokens.installation_id}`
    if (old && Number(old.organization_id) !== Number(org.id))
      throw new HTTPException(409, {
        message: 'This Vercel installation is connected to another organization.',
      })
    if (old) return String(old.id)
    const [row] =
      await tx`insert into openstead.vercel_installations(organization_id,configuration_id,team_id,owner_id,added_by) values(${org.id},${tokens.installation_id},${tokens.team_id ?? null},${tokens.user_id},${c.get('account').id}) returning id`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${org.id},'integration.vercel_installed',${tx.json({ installation_id: row.id })})`
    return String(row.id)
  })
  return c.json({ id }, 201)
})
vercelIntegration.get(root + '/vercel/projects/:id', async (c) => {
  const i = await installation(c, z.string().uuid().parse(c.req.param('id')))
  const result = []
  let until: string | undefined
  for (let n = 0; n < 10; n++) {
    const page = z
      .object({
        projects: z.array(projectSchema),
        pagination: z.object({ next: z.number().nullable() }).optional(),
      })
      .parse(await vercelRequest(i, '/v9/projects?limit=100' + (until ? '&until=' + until : '')))
    result.push(...page.projects)
    if (!page.pagination?.next) return c.json({ projects: result })
    until = String(page.pagination.next)
  }
  throw new HTTPException(422, { message: 'Limit this installation to fewer than 1,000 projects.' })
})
async function sync(c: Context<Env>, row: Connection, i: Installation) {
  const p = await projectAccess(c.get('account').id, row.project_ref, true)
  if (Number(p.organization_id) !== Number(i.organization_id) || !p.runtime_secrets)
    throw new HTTPException(409, {
      message: 'Select a project in this organization with an active runtime.',
    })
  const url = projectResponse(p).restUrl.replace('/rest/v1', '')
  if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(url).hostname))
    throw new HTTPException(409, {
      message:
        'Vercel deployments cannot reach this local project. Configure a public project gateway before syncing environments.',
    })
  await vercelRequest(i, '/v9/projects/' + encodeURIComponent(row.foreign_project_id))
  const value = await sql.begin(async (tx) => {
    const [project] =
      await tx`select runtime_secrets from openstead.projects where ref=${p.ref} for update`
    const secret = openRuntimeSecrets(project.runtime_secrets)
    const [locked] =
      await tx`select api_key_id from openstead.vercel_connections where id=${row.id} for update`
    if (!locked)
      throw new HTTPException(409, {
        message: 'This connection was disconnected. Refresh the page.',
      })
    let key = secret.apiKeys.find((k) => k.id === locked.api_key_id)
    if (!key) {
      if (secret.apiKeys.length >= 20)
        throw new HTTPException(409, {
          message: 'Revoke an unused API key before connecting Vercel.',
        })
      key = {
        id: randomUUID(),
        type: 'publishable',
        name: 'vercel-' + row.id,
        description: 'Vercel integration connection',
        value: 'os_publishable_' + randomToken(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }
      secret.apiKeys.push(key)
      await tx`update openstead.projects set runtime_secrets=${sealRuntimeSecrets(secret)} where ref=${p.ref}`
      await tx`update openstead.vercel_connections set api_key_id=${key.id} where id=${row.id}`
    }
    return key.value
  })
  await vercelRequest(
    i,
    '/v10/projects/' + encodeURIComponent(row.foreign_project_id) + '/env?upsert=true',
    'POST',
    [
      {
        key: row.public_env_var_prefix + 'OPENSTEAD_URL',
        value: url,
        type: 'plain',
        target: row.env_sync_targets,
        configurationId: i.configuration_id,
      },
      {
        key: row.public_env_var_prefix + 'OPENSTEAD_PUBLISHABLE_KEY',
        value,
        type: 'plain',
        target: row.env_sync_targets,
        configurationId: i.configuration_id,
      },
    ]
  )
  await sql`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${i.organization_id},'integration.vercel_env_synced',${sql.json({ connection_id: row.id, targets: row.env_sync_targets })})`
}
vercelIntegration.post(root + '/vercel/connections', async (c) => {
  const body = z
    .object({
      organization_integration_id: z.string().uuid(),
      connection: z.object({
        foreign_project_id: z.string().regex(/^prj_[A-Za-z0-9]+$/),
        supabase_project_ref: z.string().regex(/^[a-f0-9]{20}$/),
        metadata: z.record(z.unknown()),
      }),
    })
    .strict()
    .parse(await c.req.json())
  const i = await installation(c, body.organization_integration_id, true),
    p = await projectAccess(c.get('account').id, body.connection.supabase_project_ref, true)
  if (Number(i.organization_id) !== Number(p.organization_id))
    throw new HTTPException(403, { message: 'Choose a project in the connected organization.' })
  const remote = projectSchema.parse(
    await vercelRequest(i, '/v9/projects/' + encodeURIComponent(body.connection.foreign_project_id))
  )
  const [row] = await sql<
    Connection[]
  >`insert into openstead.vercel_connections(installation_id,project_ref,foreign_project_id,metadata) values(${i.id},${p.ref},${remote.id},${sql.json(remote)}) on conflict(installation_id,foreign_project_id) do update set metadata=excluded.metadata where openstead.vercel_connections.project_ref=excluded.project_ref returning *`
  if (!row)
    throw new HTTPException(409, {
      message: 'This Vercel project is already connected to another project.',
    })
  return c.json(present(row), 201)
})
vercelIntegration.post(root + '/vercel/connections/:id/sync-envs', async (c) => {
  const { row, i } = await connection(c, z.string().uuid().parse(c.req.param('id')))
  await sync(c, row, i)
  return c.json({ success: true })
})
vercelIntegration.patch(root + '/vercel/connections/:id', async (c) => {
  const { row } = await connection(c, z.string().uuid().parse(c.req.param('id')))
  const body = z
    .object({
      env_sync_targets: targetSchema,
      public_env_var_prefix: z
        .string()
        .regex(/^[A-Z][A-Z0-9_]{0,40}_$|^$/)
        .optional(),
    })
    .strict()
    .parse(await c.req.json())
  if (
    row.api_key_id &&
    body.public_env_var_prefix !== undefined &&
    body.public_env_var_prefix !== row.public_env_var_prefix
  )
    throw new HTTPException(409, {
      message:
        'Disconnect and reconnect before changing the prefix of synced environment variables.',
    })
  const [updated] = await sql<
    Connection[]
  >`update openstead.vercel_connections set env_sync_targets=${sql.json(body.env_sync_targets)},public_env_var_prefix=${body.public_env_var_prefix ?? row.public_env_var_prefix},updated_at=now() where id=${row.id} returning *`
  return c.json(present(updated))
})
vercelIntegration.delete(root + '/vercel/connections/:id', async (c) => {
  const { row, i } = await connection(c, z.string().uuid().parse(c.req.param('id')))
  let remoteEnvs: unknown
  try {
    remoteEnvs = await vercelRequest(
      i,
      '/v10/projects/' + encodeURIComponent(row.foreign_project_id) + '/env'
    )
  } catch (error) {
    if (!(error instanceof HTTPException) || error.status !== 404) throw error
    remoteEnvs = { envs: [] }
  }
  const envs = z
    .object({
      envs: z.array(
        z.object({
          id: z.string(),
          configurationId: z.string().optional(),
          key: z.string(),
        })
      ),
    })
    .parse(remoteEnvs)
  for (const env of envs.envs)
    if (
      env.configurationId === i.configuration_id &&
      [
        row.public_env_var_prefix + 'OPENSTEAD_URL',
        row.public_env_var_prefix + 'OPENSTEAD_PUBLISHABLE_KEY',
      ].includes(env.key)
    )
      await vercelRequest(
        i,
        '/v9/projects/' +
          encodeURIComponent(row.foreign_project_id) +
          '/env/' +
          encodeURIComponent(env.id),
        'DELETE'
      )
  await sql.begin(async (tx) => {
    const [p] =
      await tx`select runtime_secrets from openstead.projects where ref=${row.project_ref} for update`
    if (p?.runtime_secrets) {
      const secret = openRuntimeSecrets(p.runtime_secrets)
      secret.apiKeys = secret.apiKeys.filter((k) => k.id !== row.api_key_id)
      await tx`update openstead.projects set runtime_secrets=${sealRuntimeSecrets(secret)} where ref=${row.project_ref}`
    }
    await tx`delete from openstead.vercel_connections where id=${row.id}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${i.organization_id},'integration.vercel_disconnected',${tx.json({ connection_id: row.id })})`
  })
  return c.body(null, 204)
})
vercelIntegration.post('/integrations/vercel/webhook', async (c) => {
  const secret = vercelSettings.OPENSTEAD_VERCEL_CLIENT_SECRET
  if (!secret) throw new HTTPException(503, { message: 'Vercel integration is not configured.' })
  const body = Buffer.from(await c.req.arrayBuffer())
  const signature = c.req.header('x-vercel-signature')
  if (
    !signature ||
    !/^[a-f0-9]{40}$/.test(signature) ||
    !timingSafeEqual(
      Buffer.from(signature, 'hex'),
      createHmac('sha1', secret).update(body).digest()
    )
  )
    throw new HTTPException(401, { message: 'Invalid Vercel webhook signature.' })
  const event = z
    .object({
      id: z.string().min(1).max(200),
      type: z.string(),
      createdAt: z.number(),
      payload: z.unknown(),
    })
    .parse(JSON.parse(body.toString()))
  if (Math.abs(Date.now() - event.createdAt) > 25 * 3600000)
    throw new HTTPException(400, { message: 'Vercel webhook is outside its delivery window.' })
  if (event.type !== 'integration-configuration.removed') return c.json({ received: true })
  const payload = z
    .object({ configuration: z.object({ id: z.string().regex(/^icfg_[A-Za-z0-9]+$/) }) })
    .parse(event.payload)
  await sql.begin(async (tx) => {
    const inserted =
      await tx`insert into openstead.vercel_webhook_deliveries(id) values(${event.id}) on conflict do nothing returning id`
    if (!inserted.length) return
    const [i] =
      await tx`select * from openstead.vercel_installations where configuration_id=${payload.configuration.id} for update`
    if (!i) return
    const connections =
      await tx`select * from openstead.vercel_connections where installation_id=${i.id} order by project_ref`
    for (const row of connections) {
      const [p] =
        await tx`select runtime_secrets from openstead.projects where ref=${row.project_ref} for update`
      if (p?.runtime_secrets) {
        const secrets = openRuntimeSecrets(p.runtime_secrets)
        secrets.apiKeys = secrets.apiKeys.filter((key) => key.id !== row.api_key_id)
        await tx`update openstead.projects set runtime_secrets=${sealRuntimeSecrets(secrets)} where ref=${row.project_ref}`
      }
    }
    await tx`insert into openstead.audit_events(organization_id,action,details) values(${i.organization_id},'integration.vercel_uninstalled',${tx.json({ installation_id: i.id })})`
    await tx`delete from openstead.vercel_installations where id=${i.id}`
  })
  return c.json({ received: true })
})
