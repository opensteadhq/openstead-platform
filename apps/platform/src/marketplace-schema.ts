import type { TransactionSql } from 'postgres'
import { z } from 'zod'
import { appUrl } from './oauth-policy.ts'
export const marketplaceManifest = z
  .object({
    slug: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/),
    title: z.string().min(1).max(80),
    description: z.string().min(1).max(300),
    content: z.string().min(1).max(20000),
    website_url: appUrl,
    documentation_url: appUrl,
    installation_url: appUrl,
    listing_logo: z
      .string()
      .regex(/^\/[a-zA-Z0-9_./-]+\.(svg|png|webp)$/)
      .default('/img/openstead/openstead-mark.svg'),
    built_by: z.string().min(1).max(80),
  })
  .strict()
export async function migrateMarketplace(tx: TransactionSql) {
  await tx`create table if not exists openstead.marketplace_listings(slug text primary key,app_id uuid not null references openstead.oauth_apps(id) on delete cascade,manifest jsonb not null,published_at timestamptz,created_at timestamptz not null default now())`
  await tx`create table if not exists openstead.partner_installations(project_ref text not null references openstead.projects(ref) on delete cascade,listing_slug text not null references openstead.marketplace_listings(slug) on delete cascade,grant_id uuid references openstead.oauth_grants(id) on delete set null,authorized_at timestamptz,expires_at timestamptz not null default now()+interval '10 minutes',created_at timestamptz not null default now(),primary key(project_ref,listing_slug))`
}
