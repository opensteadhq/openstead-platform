import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { z } from 'zod'
import { sql } from '../src/database.ts'
import { openRuntimeSecrets } from '../src/project-runtime.ts'
import { runtimeApiKey } from '../src/project-api-key-token.ts'
const ref = z
  .string()
  .regex(/^[a-f0-9]{20}$/)
  .parse(process.argv[2])
const directory = resolve(process.argv[3] ?? '../..' + '/../openstead-js')
try {
  const { createClient } = await import(
    pathToFileURL(resolve(directory, 'packages/core/supabase-js/dist/index.mjs')).href
  )
  const [p] =
    await sql`select * from openstead.projects where ref=${ref} and status='ACTIVE_HEALTHY'`
  if (!p?.runtime_secrets) throw new Error('Choose an active local project.')
  const secret = openRuntimeSecrets(p.runtime_secrets),
    key = await runtimeApiKey(ref, 'service_role', secret.jwtSecret)
  const client = createClient(`http://localhost:8083/project/${ref}`, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const users = await client.auth.admin.listUsers({ page: 1, perPage: 1 })
  if (users.error) throw users.error
  const buckets = await client.storage.listBuckets()
  if (buckets.error) throw buckets.error
  // A catalog-discovery read does not mutate a retained project.
  const response = await fetch(`http://localhost:8083/project/${ref}/rest/v1/`, {
    headers: { apikey: key, Authorization: 'Bearer ' + key },
  })
  if (!response.ok) throw new Error('Data API discovery failed.')
  const document = await response.json()
  console.log(
    JSON.stringify({
      sdkFork: 'opensteadhq/openstead-js',
      authAdminRead: true,
      storageBucketRead: true,
      dataApiDiscovery: Boolean(document.paths),
    })
  )
} finally {
  await sql.end()
}
