import { publicPostgresConfigured, publicPostgresEndpoint } from './public-postgres.ts'
import { runtimeProjectScope } from './runtime-project-scope.ts'
import { blockStorageEnabled } from './project-block-storage.ts'
import { entitlements } from './plan-entitlements.ts'
import { legacyProjectBaseUrl, productionNetwork, publicProjectBaseUrl, publicProjectUrl } from './production-network.ts'
import { publicApiDocument } from './project-openapi.ts'
import { haEligibility } from './project-ha.ts'
import { listReplicaRecords } from './project-replica-runtime.ts'
import { assertComputeCapacity } from './project-compute.ts'
import { addonBilling, computeAddons, monthly, recoveryVariants } from './project-addon-pricing.ts'
import { AUTO_RLS_SQL } from './project-security-sql.ts'
import { randomBytes } from 'node:crypto'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { SignJWT } from 'jose'
import postgres from 'postgres'
import { z } from 'zod'
import { config } from './config.ts'
import { sql } from './database.ts'
import { authenticate, membership, type Env } from './security.ts'
import {
  docker,
  openRuntimeSecrets,
  runtimeSettings,
  sealRuntimeSecrets,
  type RuntimeProject,
} from './project-runtime.ts'

const createSchema = z
  .object({
    organization_slug: z.string().min(1),
    name: z.string().trim().min(3).max(64),
    db_pass: z
      .string()
      .min(12)
      .max(128)
      .regex(/^[^\r\n\0]+$/),
    cloud_provider: z.literal('AWS'),
    db_region: z
      .string()
      .regex(/^[a-z0-9-]+$/)
      .optional(),
    region_selection: z.object({ type: z.literal('auto'), code: z.literal('auto') }).optional(),
    db_sql: z.string().max(48000).optional(),
    auth_site_url: z.string().url().optional(),
    db_pricing_tier_id: z.literal('tier_free').optional(),
    desired_instance_size: z.enum(['nano', 'micro']).optional(),
    high_availability: z.boolean().optional(),
    postgres_engine: z.literal('17').optional(),
    release_channel: z.literal('ga').optional(),
    data_api_exposed_schemas: z
      .array(z.enum(['public']))
      .max(1)
      .optional(),
    data_api_use_api_schema: z.literal(false).optional(),
    data_api_revoke_default_privileges: z.boolean().optional(),
  })
  .strict()
export const projects = new Hono<Env>()
projects.use('*', authenticate)
export const projectResponse = (p: RuntimeProject) => ({
  id: Number(p.id),
  ref: p.ref,
  name: p.name,
  parentRef: p.parent_project_ref ?? p.ref,
  ...(p.parent_project_ref ? { parent_project_ref: p.parent_project_ref } : {}),
  organization_id: Number(p.organization_id),
  organization_slug: '',
  cloud_provider: 'OPENSTEAD',
  region: p.region,
  status: p.status,
  inserted_at: p.created_at.toISOString(),
  updated_at: p.updated_at?.toISOString() ?? p.created_at.toISOString(),
  subscription_id: '',
  connectionString: `openstead-primary:${p.ref}`,
  db_host: '127.0.0.1',
  dbVersion: p.postgres_version ?? '17',
  restUrl: publicProjectUrl(p.ref, 'rest'),
  is_branch_enabled: true,
  is_physical_backups_enabled: false,
  high_availability: p.high_availability ?? false,
  infra_compute_size: p.compute_size ?? 'nano',
  integration_source: null,
  is_hibernating: false,
})
export async function projectAccess(userId: string, ref: string, write = false) {
  const [p] = await sql<
    (RuntimeProject & { slug: string; role: string; mfa_enforced: boolean })[]
  >`select p.*,b.parent_project_ref,o.slug,m.role,o.mfa_enforced from openstead.projects p join openstead.organizations o on o.id=p.organization_id join openstead.memberships m on m.organization_id=o.id left join openstead.project_branches b on b.project_ref=p.ref where p.ref=${ref} and ${runtimeProjectScope('p.ref')} and p.status<>'REMOVED' and m.user_id=${userId}`
  if (!p) throw new HTTPException(404, { message: 'Project not found.' })
  if (write && !['owner', 'administrator'].includes(p.role))
    throw new HTTPException(403, {
      message: 'Your role cannot change project data.',
    })
  return p
}
projects.get('/available-regions', async (c) => {
  await membership(c.get('account').id, z.string().parse(c.req.query('organization_slug')))
  const enabled = runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER === 'docker'
  return c.json({
    all: {
      specific: [],
      smartGroup: [],
      ...(enabled
        ? {
            auto: {
              code: 'auto',
              type: 'auto',
              name: productionNetwork.OPENSTEAD_RUNTIME_REGION_NAME,
            },
          }
        : {}),
    },
    recommendations: enabled
      ? {
          auto: {
            code: 'auto',
            type: 'auto',
            name: productionNetwork.OPENSTEAD_RUNTIME_REGION_NAME,
          },
        }
      : {},
  })
})
export async function createProject(
  c: Context<Env>,
  body: z.infer<typeof createSchema>,
  branch?: {
    parent: string
    name: string
    gitBranch?: string
    persistent: boolean
    withData: boolean
    baseline: string
  }
) {
  if (runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER === 'disabled')
    throw new HTTPException(503, {
      message: 'Project provisioning is not configured. Contact the Openstead operator.',
    })
  const actor = c.get('account'),
    org = await membership(actor.id, body.organization_slug, ['owner', 'administrator'])
  const grant = c.get('tokenGrant')
  if (grant?.organizationIds && !grant.organizationIds.includes(String(org.id)))
    throw new HTTPException(404, { message: 'Organization not found.' })
  if (org.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, {
      message: 'Complete MFA verification before creating a project.',
    })
  if (
    !body.high_availability &&
    body.desired_instance_size === 'micro' &&
    config.NODE_ENV === 'production'
  )
    throw new HTTPException(409, {
      message:
        'Create the project on Nano, then review and confirm the Micro price in Infrastructure.',
    })
  if (!body.region_selection && !body.db_region)
    throw new HTTPException(400, { message: 'Select an available region.' })
  if (body.db_region && body.db_region !== productionNetwork.OPENSTEAD_RUNTIME_REGION)
    throw new HTTPException(400, { message: 'Select an available region.' })
  if (body.high_availability && !(await haEligibility()).available)
    throw new HTTPException(503, {
      message:
        'High availability requires the configured Multigres runtime. No project or charge was created.',
    })
  if (
    body.high_availability &&
    body.desired_instance_size &&
    body.desired_instance_size !== 'micro'
  )
    throw new HTTPException(400, {
      message: 'The local Multigres cluster has a fixed three-node Micro allocation.',
    })
  await docker(['image', 'inspect', 'postgres:17-alpine'])
  await docker(['image', 'inspect', 'postgrest/postgrest:v13.0.7'])
  const secret = sealRuntimeSecrets({
    password: body.db_pass,
    adminPassword: randomBytes(32).toString('hex'),
    authenticatorPassword: randomBytes(32).toString('hex'),
    jwtSecret: randomBytes(48).toString('base64'),
    initialSql: (body.db_sql ?? '').trim().startsWith(AUTO_RLS_SQL.trim())
      ? (body.db_sql ?? '').trim().slice(AUTO_RLS_SQL.trim().length).replace(/^;\s*/, '')
      : (body.db_sql ?? ''),
    autoRls: (body.db_sql ?? '').trim().startsWith(AUTO_RLS_SQL.trim()),
    dataApi: body.data_api_exposed_schemas?.length !== 0,
    revokeDefaults: body.data_api_revoke_default_privileges ?? false,
  })
  const p = await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(714014)`
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [member] =
      await tx`select role from openstead.memberships where organization_id=${org.id} and user_id=${actor.id}`
    if (!member || !['owner', 'administrator'].includes(member.role))
      throw new HTTPException(403, {
        message: 'Your current role cannot create projects.',
      })
    const [billing] =
      await tx`select coalesce(plan,'free') as plan from openstead.billing_accounts where organization_id=${org.id}`
    const [{ owned }] = await tx<
      { owned: number }[]
    >`select count(*)::int as owned from openstead.projects where organization_id=${org.id} and status not in ('REMOVED','INIT_FAILED') and ${runtimeProjectScope('ref')}`
    if (owned >= entitlements(billing?.plan).projects)
      throw new HTTPException(402, {
        message: 'The included project limit is reached. Upgrade the plan or remove a project.',
      })
    if (branch) {
      const [parent] =
        await tx`select p.ref from openstead.projects p where p.ref=${branch.parent} and p.organization_id=${org.id} and p.status='ACTIVE_HEALTHY' and not exists(select 1 from openstead.project_branches b where b.project_ref=p.ref) for update`
      if (!parent)
        throw new HTTPException(409, { message: 'The main project is not ready for branching.' })
      if (
        (
          await tx`select 1 from openstead.project_branches where parent_project_ref=${branch.parent} and name=${branch.name}`
        ).length
      )
        throw new HTTPException(409, { message: 'A branch with this name already exists.' })
    }
    await assertComputeCapacity(
      body.high_availability ? 'micro' : (body.desired_instance_size ?? 'nano'),
      'new',
      tx,
      body.high_availability ? 3 : 1
    )
    const [p] = await tx<
      RuntimeProject[]
    >`insert into openstead.projects(ref,organization_id,name,status,region,created_by,runtime_secrets,compute_size,high_availability,storage_advanced) values(${randomBytes(10).toString('hex')},${org.id},${body.name},'COMING_UP',${productionNetwork.OPENSTEAD_RUNTIME_REGION},${actor.id},${secret},${body.high_availability ? 'micro' : (body.desired_instance_size ?? 'nano')},${body.high_availability ?? false},true) returning *`
    if (branch)
      await tx`insert into openstead.project_branches(project_ref,parent_project_ref,name,git_branch,persistent,with_data,baseline) values(${p.ref},${branch.parent},${branch.name},${branch.gitBranch ?? null},${branch.persistent},${branch.withData},${branch.baseline})`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${actor.id},${org.id},'project.creation_requested',${tx.json({ project_ref: p.ref })})`
    return p
  })
  return { ...projectResponse(p), organization_slug: org.slug }
}
projects.post('/', async (c) =>
  c.json(await createProject(c, createSchema.parse(await c.req.json())), 201)
)
projects.get('/', async (c) => {
  const rows = await sql<
    RuntimeProject[]
  >`select p.* from openstead.projects p join openstead.memberships m on m.organization_id=p.organization_id where m.user_id=${c.get('account').id} and p.status<>'REMOVED' and not exists(select 1 from openstead.project_branches b where b.project_ref=p.ref) order by p.created_at desc`
  const grant = c.get('tokenGrant'),
    visible = grant?.organizationIds
      ? rows.filter((p) => grant.organizationIds!.includes(String(p.organization_id)))
      : rows
  return c.json(
    c.req.header('Version') === '2'
      ? {
          projects: visible.map(projectCard),
          pagination: { count: visible.length, limit: 100, offset: 0 },
        }
      : visible.map(projectResponse)
  )
})
projects.get('/:ref', async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  const [disk] =
    blockStorageEnabled && !p.high_availability
      ? await sql`select 1 from openstead.project_disks where project_ref=${p.ref}`
      : []
  return c.json({
    ...projectResponse(p),
    organization_slug: p.slug,
    disk_resize_available: !!disk && runtimeSettings.OPENSTEAD_PROJECT_PROVISIONER === 'docker',
  })
})
projects.get('/:ref/settings', async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  const connections =
    !p.high_availability && p.status === 'ACTIVE_HEALTHY'
      ? await (await import('./project-connection-runtime.ts')).ensureConnections(p)
      : undefined
  const publicConnection = publicPostgresEndpoint(p.ref)
  const base = new URL(projectResponse(p).restUrl.replace('/rest/v1', ''))
  const apiConfig = await (await import('./project-api-config.ts')).desiredConfig(p)
  const { openRuntimeSecrets } = await import('./project-runtime.ts')
  const { runtimeApiKey } = await import('./project-gateway.ts')
  return c.json({
    ...projectResponse(p),
    db_dns_name: publicConnection?.host ?? '127.0.0.1',
    db_host: publicConnection?.host ?? '127.0.0.1',
    db_name: 'postgres',
    db_user: 'postgres',
    db_port: publicConnection?.port ?? (publicPostgresConfigured ? null : (connections?.sessionPort ?? p.db_port)),
    ssl_enforced: publicConnection ? true : (connections?.config.ssl ?? false),
    app_config: {
      protocol: base.protocol.replace(':', ''),
      endpoint: base.host + base.pathname,
      db_schema: apiConfig.db_schema,
      storage_endpoint: '',
      auth_provider_callback_url: `${legacyProjectBaseUrl(p.ref)}/auth/v1/callback`,
    },
    service_api_keys: p.runtime_secrets
      ? [
          {
            name: 'anon',
            tags: 'anon',
            api_key: await runtimeApiKey(
              p.ref,
              'anon',
              openRuntimeSecrets(p.runtime_secrets).jwtSecret
            ),
          },
        ]
      : [],
  })
})
projects.get('/:ref/billing/addons', async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  const account = await membership(c.get('account').id, p.slug)
  const [drains] =
    await sql`select count(*)::int as count from openstead.project_log_drains where project_ref=${p.ref}`
  const terms = await sql`select addon,monthly_cents from openstead.project_addon_terms t
    where project_ref=${p.ref} and organization_id=${p.organization_id} and subscription_id=${account.subscription_id ?? null}
      and (addon like 'pitr_%' or (addon='ci_micro' and resource=(
        select id::text from openstead.project_compute_jobs where project_ref=${p.ref} and status='succeeded' order by finished_at desc limit 1)))`
  const currentRate = (id: string) => terms.find((t) => t.addon === id)?.monthly_cents ?? 0
  const result = computeAddons(p.compute_size, currentRate('ci_' + p.compute_size))
  const recovery = await (await import('./project-pitr.ts')).pitrInfo(p.ref)
  const variants = recoveryVariants
  return c.json({
    billing: addonBilling(account),
    log_drain_count: drains.count,
    selected_addons: [
      ...result.selected_addons,
      ...(recovery.enabled
        ? [
            {
              type: 'pitr',
              variant: {
                ...variants.find((v) => v.identifier === 'pitr_' + recovery.retention_days)!,
                ...monthly(currentRate('pitr_' + recovery.retention_days)),
              },
            },
          ]
        : []),
    ],
    available_addons: [...result.available_addons, { type: 'pitr', variants }],
  })
})
projects.get('/:ref/status', async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  return c.json({
    status: p.status,
    provisioning_step: p.provisioning_step,
    error: p.initialization_error,
    compute_size: p.compute_size ?? 'nano',
    compute_operation:
      (
        await sql`select id,status,target_size,error from openstead.project_compute_jobs where project_ref=${p.ref} order by created_at desc limit 1`
      )[0] ?? null,
  })
})
projects.get('/:ref/databases', async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  const publicConnection = publicPostgresEndpoint(p.ref)
  return c.json([
    {
      identifier: p.ref,
      inserted_at: p.created_at.toISOString(),
      status: p.status,
      size: p.compute_size ?? 'nano',
      region: p.region,
      cloud_provider: 'OPENSTEAD',
      db_port: publicConnection?.port ?? (publicPostgresConfigured ? null : p.db_port),
      db_name: 'postgres',
      db_user: 'postgres',
      db_host: publicConnection?.host ?? '127.0.0.1',
      connectionString: `openstead-primary:${p.ref}`,
      connection_string_read_only: null,
      restUrl: projectResponse(p).restUrl,
    },
    ...(await listReplicaRecords(p.ref)).map((r) => ({
      identifier: r.identifier,
      inserted_at: r.created_at.toISOString(),
      status: r.status,
      size: p.compute_size,
      region: r.region === 'local' ? p.region : r.region,
      cloud_provider: 'OPENSTEAD',
      db_port: r.db_port,
      db_name: 'postgres',
      db_user: 'postgres',
      db_host: '127.0.0.1',
      connectionString: `openstead-replica:${r.identifier}`,
      connection_string_read_only: null,
      restUrl: `${publicProjectBaseUrl(p.ref)}/replicas/${r.identifier}/rest/v1`,
      error: r.error,
    })),
  ])
})
projects.get('/:ref/databases-statuses', async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  return c.json([
    { identifier: p.ref, status: p.status },
    ...(await listReplicaRecords(p.ref)).map((r) => ({
      identifier: r.identifier,
      status: r.status,
      replicaInitializationStatus: {
        status:
          r.status === 'INIT_READ_REPLICA_FAILED'
            ? 'failed'
            : r.status === 'COMING_UP'
              ? 'in_progress'
              : 'completed',
        ...(r.error ? { error: r.error } : {}),
      },
    })),
  ])
})
projects.all('/:ref/api/rest', async (c) => {
  if (!['GET', 'HEAD'].includes(c.req.method)) {
    c.header('Allow', 'GET, HEAD')
    return c.json({ message: 'Use GET to retrieve API documentation.' }, 405)
  }
  const p = await projectAccess(c.get('account').id, c.req.param('ref'))
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (!p.rest_port || !p.runtime_secrets || p.status !== 'ACTIVE_HEALTHY')
    throw new HTTPException(503, { message: 'Resume the project and wait for it to become ready.' })
  const { desiredConfig } = await import('./project-api-config.ts')
  const { runtimeApiKey } = await import('./project-gateway.ts')
  const settings = await desiredConfig(p)
  const schemas = settings.db_schema
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
  if (!schemas.length)
    throw new HTTPException(409, { message: 'Enable the Data API to view its documentation.' })
  const schema = z
    .string()
    .regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/)
    .parse(c.req.query('schema') ?? schemas[0])
  if (!schemas.includes(schema))
    throw new HTTPException(400, { message: 'Select an exposed API schema.' })
  const secret = openRuntimeSecrets(p.runtime_secrets)
  let response: Response
  try {
    response = await fetch(`http://127.0.0.1:${p.rest_port}/`, {
      headers: {
        accept: 'application/openapi+json',
        'accept-profile': schema,
        authorization: 'Bearer ' + (await runtimeApiKey(p.ref, 'service_role', secret.jwtSecret)),
      },
      signal: AbortSignal.timeout(5000),
    })
  } catch {
    throw new HTTPException(503, {
      message: 'The Data API is unavailable. Wait and refresh the documentation.',
    })
  }
  if (!response.ok)
    throw new HTTPException(503, {
      message: 'The API schema is refreshing. Wait and refresh the documentation.',
    })
  const document = publicApiDocument(await response.json(), new URL(projectResponse(p).restUrl))
  return new Response(c.req.method === 'HEAD' ? null : JSON.stringify(document), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
})
export const projectCard = (p: RuntimeProject) => ({
  ref: p.ref,
  name: p.name,
  cloud_provider: 'OPENSTEAD',
  region: p.region,
  is_branch: Boolean(p.parent_project_ref),
  status: p.status,
  inserted_at: p.created_at.toISOString(),
  databases: [
    {
      identifier: p.ref,
      type: 'PRIMARY',
      infra_compute_size: p.compute_size ?? 'nano',
      region: p.region,
      status: p.status,
      cloud_provider: 'OPENSTEAD',
    },
  ],
  integration_source: null,
})
export async function organizationProjectList(
  userId: string,
  slug: string,
  query: Record<string, string>
) {
  const org = await membership(userId, slug),
    limit = z.coerce.number().int().min(1).max(100).default(96).parse(query.limit),
    offset = z.coerce.number().int().min(0).default(0).parse(query.offset)
  const rows = await sql<
    RuntimeProject[]
  >`select p.* from openstead.projects p where organization_id=${org.id} and status<>'REMOVED' and not exists(select 1 from openstead.project_branches b where b.project_ref=p.ref)`
  const filtered = rows.filter(
    (p) =>
      (!query.search || p.name.toLowerCase().includes(query.search.toLowerCase())) &&
      (!query.refs || query.refs.split(',').includes(p.ref)) &&
      (!query.statuses || query.statuses.split(',').includes(p.status))
  )
  filtered.sort((a, b) =>
    query.sort?.startsWith('created')
      ? a.created_at.getTime() - b.created_at.getTime()
      : a.name.localeCompare(b.name)
  )
  if (query.sort?.endsWith('desc')) filtered.reverse()
  return {
    projects: filtered.slice(offset, offset + limit).map(projectCard),
    pagination: { count: filtered.length, limit, offset },
  }
}
