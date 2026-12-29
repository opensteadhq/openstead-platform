import { reportXPurchase, xEmail } from './x-conversions.ts'
import { usageOveragesEnabled } from './quota-pricing.ts'
import { randomUUID } from 'node:crypto'
import { changeOrganizationSubscription } from './billing-subscriptions.ts'
import { billingAccount, addressSchema, taxSchema } from './billing-stripe.ts'
import { saveBillingProfile } from './billing-api.ts'
import { organizationProjectList } from './projects.ts'
import { HTTPException } from 'hono/http-exception'
import type { platformComponents } from 'api-types'
import { Hono } from 'hono'
import { z } from 'zod'
import { randomBytes } from 'node:crypto'
import { sql } from './database.ts'
import { authenticate, membership, roles, type Env } from './security.ts'

export const organizations = new Hono<Env>()
organizations.use('*', authenticate)
export const orgResponse = (o: {
  id: number
  slug: string
  name: string
  billing_email: string
  role: string
  billing_plan?: 'free' | 'pro' | 'team' | 'enterprise' | 'platform'
  stripe_customer_id?: string | null
  subscription_id?: string | null
  spend_cap?: boolean
  overage_enabled?: boolean
  subscription_status?: string | null
  opt_in_tags?: string[]
  mfa_enforced?: boolean
}) =>
  ({
    id: Number(o.id),
    slug: o.slug,
    name: o.name,
    billing_email: o.billing_email,
    is_owner: o.role === 'owner',
    billing_partner: null,
    integration_source: null,
    stripe_customer_id: o.stripe_customer_id ?? null,
    subscription_id: o.subscription_id ?? null,
    opt_in_tags: o.opt_in_tags ?? [],
    restriction_data: {},
    restriction_status: null,
    usage_billing_enabled: usageOveragesEnabled({ ...o, plan: o.billing_plan }),
    organization_requires_mfa: o.mfa_enforced ?? false,
    requires_indirect_tax_declaration: false,
    organization_missing_address: true,
    organization_missing_tax_id: true,
    plan: {
      id: o.billing_plan ?? 'free',
      name: {
        free: 'Free',
        pro: 'Pro',
        team: 'Team',
        enterprise: 'Enterprise',
        platform: 'Platform',
      }[o.billing_plan ?? 'free'],
    },
  }) satisfies platformComponents['schemas']['OrganizationResponse_Output']
organizations.get('/', async (c) => {
  const rows =
    await sql`select o.*,m.role,b.plan as billing_plan,b.stripe_customer_id,b.subscription_id,b.spend_cap,b.overage_enabled,b.subscription_status from openstead.organizations o join openstead.memberships m on m.organization_id=o.id left join openstead.billing_accounts b on b.organization_id=o.id where m.user_id=${c.get('account').id} order by o.created_at`
  const grant = c.get('tokenGrant')
  const visible = grant?.organizationIds
    ? rows.filter((o) => grant.organizationIds!.includes(String(o.id)))
    : rows
  return c.json(
    visible.map((o) =>
      orgResponse({
        id: Number(o.id),
        slug: o.slug,
        name: o.name,
        billing_email: o.billing_email,
        role: o.role,
        mfa_enforced: o.mfa_enforced,
        opt_in_tags: o.opt_in_tags,
        billing_plan: o.billing_plan,
        stripe_customer_id: o.stripe_customer_id,
        subscription_id: o.subscription_id,
        spend_cap: o.spend_cap,
        overage_enabled: o.overage_enabled,
        subscription_status: o.subscription_status,
      })
    )
  )
})
organizations.post('/', async (c) => {
  const body = z
    .object({
      name: z.string().trim().min(1).max(80),
      xAdsConsent: z.unknown().optional(),
      tier: z.enum(['tier_free', 'tier_pro', 'tier_team', 'tier_payg']),
      payment_method: z.string().regex(/^pm_/).optional(),
      billing_name: z.string().trim().min(1).max(200).optional(),
      address: addressSchema.optional(),
      tax_id: taxSchema.optional(),
      kind: z.string().optional(),
      size: z.string().optional(),
    })
    .parse(await c.req.json())
  if (body.tier !== 'tier_free' && (!body.payment_method || !body.address))
    throw new HTTPException(400, {
      message: 'Add a payment method and billing address to create a paid organization.',
    })
  const user = c.get('account')
  const prefix =
    body.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 45) || 'organization'
  const slug = `${prefix}-${randomBytes(5).toString('hex')}`
  const created = await sql.begin(async (tx) => {
    const [org] =
      await tx`insert into openstead.organizations(slug,name,billing_email) values(${slug},${body.name},${user.email}) returning *`
    await tx`insert into openstead.memberships(organization_id,user_id,role) values(${org.id},${user.id},'owner')`
    await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${user.id},${org.id},'organization.created')`
    return org
  })
  if (body.tier !== 'tier_free') {
    await billingAccount(Number(created.id))
    await saveBillingProfile(
      Number(created.id),
      { address: body.address, billing_name: body.billing_name, tax_id: body.tax_id },
      user.id
    )
    const result = await changeOrganizationSubscription(
      Number(created.id),
      { tier: body.tier, payment_method: body.payment_method },
      user.id,
      z
        .string()
        .uuid()
        .parse(c.req.header('Idempotency-Key') ?? randomUUID())
    )
    if (result.pending_payment_intent_secret) return c.json(result, 202)
    if ('purchase' in result && result.purchase) {
      reportXPurchase(xEmail(c.req.raw, body.xAdsConsent, user.email), result.purchase)
    }
    return c.json({
      ...orgResponse(await membership(user.id, slug)),
      purchase: 'purchase' in result ? result.purchase : undefined,
    }, 201)
  }
  return c.json(
    orgResponse({
      id: Number(created.id),
      slug,
      name: body.name,
      billing_email: user.email,
      role: 'owner',
    }),
    201
  )
})
organizations.post('/onboarding-survey', async (c) => {
  const body = z
    .object({
      slug: z.string().min(1).max(80),
      kind: z.string().max(80).optional(),
      size: z.string().max(80).optional(),
      building: z.string().max(250).optional(),
      can_code: z.string().max(80).optional(),
    })
    .parse(await c.req.json())
  const org = await membership(c.get('account').id, body.slug)
  await sql`insert into openstead.onboarding_surveys(user_id,organization_id,answers) values(${c.get('account').id},${org.id},${JSON.stringify(body)}::jsonb) on conflict do nothing`
  return c.json({ success: true })
})
organizations.get('/:slug', async (c) =>
  c.json(orgResponse(await membership(c.get('account').id, c.req.param('slug'))))
)
organizations.patch('/:slug', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'), ['owner'])
  const body = z
    .object({
      name: z.string().trim().min(1).max(80).optional(),
      billing_email: z.string().email().max(254).optional(),
      opt_in_tags: z
        .array(
          z.enum(['AI_SQL_GENERATOR_OPT_IN', 'AI_LOG_GENERATOR_OPT_IN', 'AI_DATA_GENERATOR_OPT_IN'])
        )
        .max(3)
        .transform((v) => [...new Set(v)])
        .optional(),
    })
    .strict()
    .parse(await c.req.json())
  await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [owner] =
      await tx`select 1 from openstead.memberships where organization_id=${org.id} and user_id=${c.get('account').id} and role='owner'`
    if (!owner)
      throw new HTTPException(403, {
        message: 'Only an owner can update this organization.',
      })
    if (Object.keys(body).length) {
      await tx`update openstead.organizations set ${sql(body)} where id=${org.id}`
      await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${c.get('account').id},${org.id},'organization.updated')`
    }
  })
  return c.json(orgResponse(await membership(c.get('account').id, org.slug)))
})
organizations.delete('/:slug', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'), ['owner'])
  await sql.begin(async (tx) => {
    await tx`select id from openstead.organizations where id=${org.id} for update`
    const [owner] =
      await tx`select 1 from openstead.memberships where organization_id=${org.id} and user_id=${c.get('account').id} and role='owner'`
    if (!owner)
      throw new HTTPException(403, {
        message: 'Only an owner can delete this organization.',
      })
    const [billing] =
      await tx`select subscription_id,stripe_customer_id from openstead.billing_accounts where organization_id=${org.id}`
    if (billing?.subscription_id)
      throw new HTTPException(409, {
        message:
          'Cancel the subscription and wait until the billing period ends before deleting this organization.',
      })
    const [project] =
      await tx`select 1 from openstead.projects where organization_id=${org.id} and status<>'REMOVED' limit 1`
    if (project)
      throw new HTTPException(409, {
        message:
          'Delete or transfer this organization’s projects before deleting the organization.',
      })
    await tx`insert into openstead.audit_events(user_id,organization_id,action) values(${c.get('account').id},${org.id},'organization.deleted')`
    await tx`delete from openstead.organizations where id=${org.id}`
  })
  return c.json({ success: true })
})
organizations.get('/:slug/roles', async (c) => {
  await membership(c.get('account').id, c.req.param('slug'))
  return c.json({
    org_scoped_roles: roles.map((r) => ({
      id: r.id,
      name: r.name,
      description: null,
      projects: [],
      base_role_id: null,
    })),
    project_scoped_roles: [],
  })
})
organizations.get('/:slug/members', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'))
  const users =
    await sql`select u.id,u.email,m.role,u.raw_user_meta_data,exists(select 1 from auth.mfa_factors f where f.user_id=u.id and f.status='verified') as mfa_enabled from openstead.memberships m join auth.users u on u.id=m.user_id where m.organization_id=${org.id}`
  return c.json(
    users.map((u) => ({
      gotrue_id: u.id,
      primary_email: u.email,
      username: u.email.split('@')[0],
      role_ids: [roles.find((r) => r.key === u.role)!.id],
      mfa_enabled: u.mfa_enabled,
      is_sso_user: false,
      metadata: {},
      avatar_url: u.raw_user_meta_data?.avatar_url ?? null,
    }))
  )
})
organizations.post('/:slug/available-versions', async (c) => {
  await membership(c.get('account').id, c.req.param('slug'))
  return c.json({
    available_versions: [
      {
        version: '17',
        postgres_engine: '17',
        release_channel: 'ga',
        is_default: true,
      },
    ],
  })
})
organizations.get('/:slug/members/reached-free-project-limit', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'))
  const members =
    await sql`select u.id,u.email from openstead.memberships m join auth.users u on u.id=m.user_id where m.organization_id=${org.id} and m.role='owner'`
  type LimitMember = platformComponents['schemas']['MemberWithFreeProjectLimit_Output']
  const exceeded: LimitMember[] = []
  const viewer = c.get('account').id
  const allowedOrganizations = c.get('tokenGrant')?.organizationIds
  for (const member of members) {
    const projects = await sql`
      select p.ref, p.name, o.slug, o.name as organization_name, o.id::text as organization_id,
        exists(select 1 from openstead.memberships v where v.organization_id=o.id and v.user_id=${viewer}) as visible
      from openstead.projects p
      join openstead.organizations o on o.id=p.organization_id
      join openstead.memberships m on m.organization_id=o.id and m.user_id=${member.id}
      left join openstead.billing_accounts b on b.organization_id=o.id
      where coalesce(b.plan,'free')='free' and p.status not in ('INIT_FAILED','REMOVED','INACTIVE')
      order by o.slug, p.created_at, p.ref`
    if (projects.length < 2) continue

    const organizations = new Map<string, {
      slug: string
      organization_name: string
      projects: { ref: string; name: string }[]
    }>()
    for (const project of projects) {
      if (!project.visible || (allowedOrganizations && !allowedOrganizations.includes(project.organization_id)))
        continue
      let organization = organizations.get(project.slug)
      if (!organization) {
        organization = { slug: project.slug, organization_name: project.organization_name, projects: [] }
        organizations.set(project.slug, organization)
      }
      organization.projects.push({ ref: project.ref, name: project.name })
    }
    exceeded.push({
      primary_email: member.email,
      username: member.email.split('@')[0],
      free_project_limit: 2,
      free_plan_organizations: [...organizations.values()],
    })
  }
  return c.json(exceeded)
})
organizations.get('/:slug/projects', async (c) => {
  return c.json(
    await organizationProjectList(c.get('account').id, c.req.param('slug'), c.req.query())
  )
})
organizations.get('/:slug/audit-logs', async (c) => {
  const org = await membership(c.get('account').id, c.req.param('slug'), ['owner'])
  return c.json(
    await sql`select id,action,created_at from openstead.audit_events where organization_id=${org.id} order by id desc limit 100`
  )
})
