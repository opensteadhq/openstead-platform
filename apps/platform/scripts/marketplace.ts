import { readFile } from 'node:fs/promises'
import { sql, migrate } from '../src/database.ts'
import { marketplaceManifest } from '../src/marketplace-schema.ts'
import { z } from 'zod'
const args = process.argv.slice(2),
  file = args[0],
  appId = z.string().uuid().parse(args[1]),
  publish = args.includes('--publish')
if (!file)
  throw Error(
    'Usage: node --env-file=.env scripts/marketplace.ts manifest.json oauth-app-uuid [--publish]'
  )
const manifest = marketplaceManifest.parse(JSON.parse(await readFile(file, 'utf8')))
if (['github', 'vercel'].includes(manifest.slug))
  throw Error('Native connector slugs are reserved.')
try {
  await migrate()
  const [app] = await sql`select id from openstead.oauth_apps where id=${appId}`
  if (!app) throw Error('Register the partner OAuth application before publishing a listing.')
  await sql`insert into openstead.marketplace_listings(slug,app_id,manifest,published_at) values(${manifest.slug},${appId},${sql.json(manifest)},${publish ? new Date() : null}) on conflict(slug) do update set app_id=excluded.app_id,manifest=excluded.manifest,published_at=excluded.published_at`
  console.log(manifest.slug + ': ' + (publish ? 'published' : 'draft'))
} finally {
  await sql.end()
}
