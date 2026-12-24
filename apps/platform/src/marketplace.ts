import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { config } from './config.ts'
import { githubSettings } from './github-client.ts'
import { vercelSettings } from './vercel-client.ts'
import { marketplaceManifest } from './marketplace-schema.ts'
const category = {
  id: 'developer-tools',
  name: 'Developer tools',
  slug: 'developer-tools',
  description: 'Connect your development workflow to Openstead.',
}
const native = () => [
  ...(githubSettings.OPENSTEAD_GITHUB_CLIENT_ID && githubSettings.OPENSTEAD_GITHUB_CLIENT_SECRET
    ? [
        {
          slug: 'github',
          title: 'GitHub',
          description: 'Connect a repository using the Openstead GitHub App.',
          website_url: 'https://github.com',
          documentation_url: 'https://openstead.tech/docs',
          listing_logo: '/img/icons/github-icon.svg',
        },
      ]
    : []),
  ...(vercelSettings.OPENSTEAD_VERCEL_CLIENT_ID && vercelSettings.OPENSTEAD_VERCEL_CLIENT_SECRET
    ? [
        {
          slug: 'vercel',
          title: 'Vercel',
          description: 'Connect Vercel projects to Openstead.',
          website_url: 'https://vercel.com',
          documentation_url: 'https://openstead.tech/docs',
          listing_logo: '/img/icons/vercel-icon.svg',
        },
      ]
    : []),
]
const present = (
  m: {
    slug: string
    title: string
    description: string
    website_url: string
    documentation_url: string
    listing_logo: string
    content?: string
    built_by?: string
    installation_url?: string
  },
  appId: string | null = null
) => ({
  ...m,
  id: m.slug,
  content: m.content ?? m.description,
  built_by: m.built_by ?? 'Openstead',
  categories: [category],
  featured: false,
  installation_identification_method: appId ? 'oauth_authorization' : 'integration_status',
  installation_url_type: 'post',
  installation_url: m.installation_url ?? null,
  edge_function_secret_name: null,
  secret_key_prefix: null,
  oauth_app_id: appId,
  partner_id: null,
  partner_logo: null,
  partner_name: m.built_by ?? 'Openstead',
  partner_slug: 'openstead',
  images: [],
  published_in_marketplace_at: new Date().toISOString(),
  review_status: 'approved',
  youtube_id: null,
})
export const marketplace = new Hono<Env>()
marketplace.get('/platform/marketplace/categories', authenticate, (c) => c.json([category]))
marketplace.get('/platform/marketplace/listings', authenticate, async (c) => {
  const rows =
    await sql`select slug,app_id,manifest,published_at from openstead.marketplace_listings where published_at is not null order by slug`
  return c.json([
    ...native().map((m) => present(m)),
    ...rows.map((row) => ({
      ...present(marketplaceManifest.parse(row.manifest), row.app_id),
      published_in_marketplace_at: row.published_at.toISOString(),
    })),
  ])
})
async function access(c: Context<Env>, write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  return p
}
marketplace.get('/platform/integrations/partners/:ref', authenticate, async (c) => {
  const p = await access(c),
    orgUrl = new URL('/org/' + p.slug + '/apps', config.SITE_URL).href
  const [github] = await sql`select 1 from openstead.github_connections where project_ref=${p.ref}`
  const [vercel] = await sql`select 1 from openstead.vercel_connections where project_ref=${p.ref}`
  const rows =
    await sql`select l.slug,i.authorized_at,i.expires_at,g.id as grant_id from openstead.partner_installations i join openstead.marketplace_listings l on l.slug=i.listing_slug left join openstead.oauth_grants g on g.id=i.grant_id where i.project_ref=${p.ref} and l.published_at is not null`
  return c.json({
    integrations: [
      ...(github ? [{ listing_slug: 'github', status: 'ready' }] : []),
      ...(vercel ? [{ listing_slug: 'vercel', status: 'ready' }] : []),
      ...rows.map((row) => ({
        listing_slug: row.slug,
        status: row.grant_id
          ? 'ready'
          : row.authorized_at || row.expires_at < new Date()
            ? 'error'
            : 'installing',
        partner_links: { manage: orgUrl },
        ...(!row.grant_id && (row.authorized_at || row.expires_at < new Date())
          ? {
              user_alert: {
                message:
                  'Authorization is no longer active. Start the integration installation again.',
              },
            }
          : {}),
      })),
    ],
  })
})
marketplace.post('/platform/integrations/partners/:ref/:listing_slug', authenticate, async (c) => {
  if (c.get('authKind') !== 'session')
    throw new HTTPException(403, { message: 'Sign in to connect an integration.' })
  const p = await access(c, true),
    slug = c.req.param('listing_slug')
  if (native().some((m) => m.slug === slug))
    return c.json({
      redirectUrl: new URL('/project/' + p.ref + '/settings/integrations', config.SITE_URL).href,
    })
  const [listing] =
    await sql`select * from openstead.marketplace_listings where slug=${slug} and published_at is not null`
  if (!listing)
    throw new HTTPException(404, {
      message: 'Integration is not available in the Openstead marketplace.',
    })
  const manifest = marketplaceManifest.parse(listing.manifest)
  const [grant] =
    await sql`select id from openstead.oauth_grants where app_id=${listing.app_id} and organization_id=${p.organization_id}`
  if (!grant && p.role !== 'owner')
    throw new HTTPException(403, {
      message: 'Ask an organization owner to authorize this application.',
    })
  await sql.begin(async (tx) => {
    await tx`insert into openstead.partner_installations(project_ref,listing_slug,grant_id,authorized_at) values(${p.ref},${slug},${grant?.id ?? null},${grant ? new Date() : null}) on conflict(project_ref,listing_slug) do update set grant_id=excluded.grant_id,authorized_at=excluded.authorized_at,expires_at=now()+interval '10 minutes'`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'marketplace.installation_started',${tx.json({ project_ref: p.ref, listing_slug: slug })})`
  })
  const redirect = new URL(manifest.installation_url)
  redirect.searchParams.set('project_ref', p.ref)
  return c.json({ redirectUrl: redirect.href })
})
