import { requireQuota } from './quota-worker.ts'
import { publicProjectUrl } from './production-network.ts'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { openRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'
import { runtimeApiKey } from './project-gateway.ts'

export const projectStorage = new Hono<Env>()
const bucketId = z
  .string()
  .min(1)
  .max(100)
  .refine((v) => !/[\/\\\x00-\x1f]/.test(v))
const objectPath = z.string().min(1).max(1024)
const urlOptions = z.object({
  download: z.boolean().optional(),
  downloadName: z.string().max(255).optional(),
  versionId: z.string().uuid().optional(),
  transform: z
    .object({
      width: z.number().int().min(0).max(8192).optional(),
      height: z.number().int().min(0).max(8192).optional(),
      resize: z.enum(['cover', 'contain', 'fill']).optional(),
      quality: z.number().int().min(20).max(100).optional(),
      format: z.literal('origin').optional(),
    })
    .optional(),
})
function downloadable(url: string, options?: z.infer<typeof urlOptions>) {
  const result = new URL(url)
  if (options?.download) result.searchParams.set('download', options.downloadName ?? '')
  return result.toString()
}

const listingOptions = z.object({
  limit: z.number().int().min(1).max(1000).optional(),
  offset: z.number().int().min(0).optional(),
  search: z.string().optional(),
  exactMatch: z.boolean().optional(),
  sortBy: z
    .object({
      column: z.enum(['name', 'updated_at', 'created_at', 'last_accessed_at']),
      order: z.enum(['asc', 'desc']).optional(),
    })
    .optional(),
  noncurrentVersions: z.enum(['include', 'exclude', 'only']).optional(),
  deleteMarkers: z.enum(['include', 'exclude', 'only']).optional(),
})
const bucketBody = z.object({
  id: bucketId,
  public: z.boolean().optional(),
  type: z.literal('STANDARD').optional(),
  file_size_limit: z.number().int().positive().max(52428800).nullable().optional(),
  allowed_mime_types: z.array(z.string().max(255)).max(100).nullable().optional(),
  versioning_status: z.enum(['ENABLED', 'DISABLED', 'SUSPENDED']).optional(),
})
async function authorize(c: Context<Env>, write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (p.status !== 'ACTIVE_HEALTHY' || !p.storage_port || !p.runtime_secrets)
    throw new HTTPException(503, {
      message: 'Project Storage is not ready. Restart the project to initialize it.',
    })
  return p
}
async function upstream(p: RuntimeProject, path: string, method = 'GET', body?: unknown) {
  if (
    ['POST', 'PUT', 'PATCH'].includes(method) &&
    path.startsWith('/object/') &&
    !/^\/object\/(list|sign|info)(\/|$)/.test(path)
  )
    await requireQuota(p.ref, 'STORAGE_SIZE')
  const secret = openRuntimeSecrets(p.runtime_secrets!)
  try {
    return await fetch(`http://127.0.0.1:${p.storage_port}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-host': p.ref,
        Authorization: `Bearer ${await runtimeApiKey(p.ref, 'service_role', secret.jwtSecret)}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(30000),
    })
  } catch {
    throw new HTTPException(502, { message: 'Project Storage could not be reached. Try again.' })
  }
}
function relay(response: Response) {
  return new Response(response.body, {
    status: response.status,
    headers: {
      'Content-Type': response.headers.get('content-type') ?? 'application/json',
      'Cache-Control': 'no-store',
    },
  })
}
function baseUrl(ref: string) {
  return publicProjectUrl(ref, 'storage')
}
projectStorage.get('/platform/projects/:ref/config/storage', authenticate, async (c) => {
  const p = await authorize(c),
    response = await admin(p, `/tenants/${p.ref}`)
  if (!response.ok) return relay(response)
  const value = (await response.json()) as {
    fileSizeLimit: number
    features: Record<string, unknown>
    migrationVersion: string | null
  }
  return c.json({
    fileSizeLimit: value.fileSizeLimit,
    features: value.features,
    capabilities: {
      list_v2: true,
      object_versioning: true,
      iceberg_catalog: p.storage_advanced === true,
    },
    external: { upstreamTarget: 'main' },
    migrationVersion: value.migrationVersion,
  })
})
projectStorage.patch('/platform/projects/:ref/config/storage', authenticate, async (c) => {
  const p = await credentialAccess(c, true)
  const body = z
    .object({
      fileSizeLimit: z.number().int().min(1).max(52428800).optional(),
      features: z
        .object({
          imageTransformation: z.object({ enabled: z.boolean() }).optional(),
          s3Protocol: z.object({ enabled: z.boolean() }).optional(),
        })
        .optional(),
    })
    .strict()
    .parse(await c.req.json())
  const response = await admin(p, `/tenants/${p.ref}`, 'PATCH', body)
  return relay(response)
})
projectStorage.get('/platform/storage/:ref/buckets', authenticate, async (c) => {
  const p = await authorize(c)
  const response = await upstream(p, '/bucket' + new URL(c.req.url).search)
  return relay(response)
})
projectStorage.post('/platform/storage/:ref/buckets', authenticate, async (c) => {
  const p = await authorize(c, true),
    body = bucketBody.parse(await c.req.json())
  return relay(await upstream(p, '/bucket', 'POST', { ...body, name: body.id }))
})
projectStorage.get('/platform/storage/:ref/buckets/:id', authenticate, async (c) => {
  const p = await authorize(c)
  return relay(
    await upstream(p, `/bucket/${encodeURIComponent(bucketId.parse(c.req.param('id')))}`)
  )
})
projectStorage.patch('/platform/storage/:ref/buckets/:id', authenticate, async (c) => {
  const p = await authorize(c, true),
    body = bucketBody.omit({ id: true }).parse(await c.req.json())
  return relay(
    await upstream(
      p,
      `/bucket/${encodeURIComponent(bucketId.parse(c.req.param('id')))}`,
      'PUT',
      body
    )
  )
})
projectStorage.delete('/platform/storage/:ref/buckets/:id', authenticate, async (c) => {
  const p = await authorize(c, true)
  return relay(
    await upstream(p, `/bucket/${encodeURIComponent(bucketId.parse(c.req.param('id')))}`, 'DELETE')
  )
})
projectStorage.post('/platform/storage/:ref/buckets/:id/empty', authenticate, async (c) => {
  const p = await authorize(c, true)
  return relay(
    await upstream(
      p,
      `/bucket/${encodeURIComponent(bucketId.parse(c.req.param('id')))}/empty`,
      'POST',
      {}
    )
  )
})
projectStorage.post(
  '/platform/storage/:ref/buckets/:id/objects/:action',
  authenticate,
  async (c) => {
    const action = c.req.param('action'),
      p = await authorize(c, ['move', 'copy'].includes(action)),
      id = encodeURIComponent(bucketId.parse(c.req.param('id')))
    const raw: unknown = await c.req.json()
    if (action === 'list') {
      const b = z.object({ path: z.string(), options: listingOptions.optional() }).parse(raw)
      return relay(
        await upstream(p, `/object/list/${id}`, 'POST', { prefix: b.path, ...b.options })
      )
    }
    if (action === 'list-v2') {
      const b = listingOptions
        .omit({ offset: true, search: true })
        .extend({
          prefix: z.string().default(''),
          cursor: z.string().optional(),
          with_delimiter: z.boolean().optional(),
        })
        .parse(raw)
      return relay(await upstream(p, `/object/list-v2/${id}`, 'POST', b))
    }
    if (action === 'move' || action === 'copy') {
      const b = z
        .object({
          from: objectPath,
          to: objectPath,
          sourceVersionId: z.string().uuid().optional(),
          destinationBucket: bucketId.optional(),
        })
        .parse(raw)
      return relay(
        await upstream(p, `/object/${action}`, 'POST', {
          bucketId: decodeURIComponent(id),
          sourceKey: b.from,
          destinationKey: b.to,
          sourceVersionId: b.sourceVersionId,
          destinationBucket: b.destinationBucket,
        })
      )
    }
    if (action === 'public-url') {
      const b = z.object({ path: objectPath, options: urlOptions.optional() }).parse(raw)
      const url = new URL(
        `${baseUrl(p.ref)}/${b.options?.transform ? 'render/image' : 'object'}/public/${id}/${b.path.split('/').map(encodeURIComponent).join('/')}`
      )
      if (b.options?.versionId) url.searchParams.set('versionId', b.options.versionId)
      for (const [key, value] of Object.entries(b.options?.transform ?? {}))
        url.searchParams.set(key, String(value))
      return c.json({ publicUrl: downloadable(url.toString(), b.options) })
    }
    if (action === 'sign') {
      const b = z
        .object({
          path: objectPath,
          expiresIn: z.number().int().min(1).max(604800),
          options: urlOptions.optional(),
        })
        .parse(raw)
      const response = await upstream(
        p,
        `/object/sign/${id}/${b.path.split('/').map(encodeURIComponent).join('/')}`,
        'POST',
        { expiresIn: b.expiresIn, transform: b.options?.transform, versionId: b.options?.versionId }
      )
      if (!response.ok) return relay(response)
      const result = (await response.json()) as { signedURL: string }
      return c.json({ signedUrl: downloadable(baseUrl(p.ref) + result.signedURL, b.options) })
    }
    if (action === 'sign-multi') {
      const b = z
        .object({
          path: z.array(objectPath).min(1).max(1000),
          expiresIn: z.number().int().min(1).max(604800),
        })
        .parse(raw)
      const response = await upstream(p, `/object/sign/${id}`, 'POST', {
        paths: b.path,
        expiresIn: b.expiresIn,
      })
      if (!response.ok) return relay(response)
      const result = (await response.json()) as Array<{ signedURL?: string }>
      return c.json(
        result.map((v) => ({
          ...v,
          signedUrl: v.signedURL ? baseUrl(p.ref) + v.signedURL : null,
        }))
      )
    }
    throw new HTTPException(404, { message: 'Storage action not found.' })
  }
)
projectStorage.delete('/platform/storage/:ref/buckets/:id/objects', authenticate, async (c) => {
  const p = await authorize(c, true),
    id = encodeURIComponent(bucketId.parse(c.req.param('id')))
  const b = z
    .object({
      paths: z
        .array(z.union([objectPath, z.object({ path: objectPath, versionId: z.string().uuid() })]))
        .min(1)
        .max(1000),
    })
    .parse(await c.req.json())
  return relay(await upstream(p, `/object/${id}`, 'DELETE', { prefixes: b.paths }))
})
for (const method of ['GET', 'PUT', 'DELETE'] as const)
  projectStorage.on(
    method,
    '/platform/storage/:ref/buckets/:id/lifecycle',
    authenticate,
    async (c) => {
      const p = await authorize(c, method !== 'GET'),
        id = encodeURIComponent(bucketId.parse(c.req.param('id')))
      const input =
        method === 'PUT'
          ? z
              .object({
                rules: z
                  .array(
                    z.object({
                      id: z.string().optional(),
                      status: z.enum(['Enabled', 'Disabled']),
                      filter: z.record(z.unknown()),
                      noncurrent_version_expiration: z.object({
                        noncurrent_days: z.number().int().min(1),
                        newer_noncurrent_versions: z.number().int().min(1).optional(),
                      }),
                    })
                  )
                  .min(1)
                  .max(1000),
              })
              .parse(await c.req.json())
          : undefined
      const body = input
        ? {
            rules: input.rules.map(({ noncurrent_version_expiration, ...rule }) => ({
              ...rule,
              noncurrentVersionExpiration: {
                noncurrentDays: noncurrent_version_expiration.noncurrent_days,
                newerNoncurrentVersions: noncurrent_version_expiration.newer_noncurrent_versions,
              },
            })),
          }
        : undefined
      const response = await upstream(p, `/bucket/${id}/lifecycle`, method, body)
      if (!response.ok && method === 'GET') {
        const error = await response
          .clone()
          .json()
          .catch(() => ({}))
        if (error.code === 'NoSuchLifecycleConfiguration')
          return c.json({ message: 'No lifecycle policy is configured.' }, 404)
      }
      if (!response.ok || method === 'DELETE') return relay(response)
      const value = (await response.json()) as {
        rules: Array<{
          id?: string
          status: string
          filter: Record<string, unknown>
          noncurrentVersionExpiration?: { noncurrentDays: number; newerNoncurrentVersions?: number }
        }>
      }
      return c.json({
        rules: value.rules.map(({ noncurrentVersionExpiration, ...rule }) => ({
          ...rule,
          noncurrent_version_expiration: noncurrentVersionExpiration
            ? {
                noncurrent_days: noncurrentVersionExpiration.noncurrentDays,
                newer_noncurrent_versions: noncurrentVersionExpiration.newerNoncurrentVersions,
              }
            : undefined,
        })),
      })
    }
  )
async function admin(p: RuntimeProject, path: string, method = 'GET', body?: unknown) {
  if (!p.storage_admin_port)
    throw new HTTPException(503, { message: 'Storage management is unavailable.' })
  return fetch(`http://127.0.0.1:${p.storage_admin_port}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      apikey: openRuntimeSecrets(p.runtime_secrets!).adminPassword,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
    redirect: 'manual',
  })
}
async function credentialAccess(c: Context<Env>, write = false) {
  const p = await authorize(c, write)
  if (!['owner', 'administrator'].includes(p.role))
    throw new HTTPException(403, {
      message: 'Only organization owners and administrators can manage Storage credentials.',
    })
  return p
}
projectStorage.get('/platform/storage/:ref/credentials', authenticate, async (c) => {
  const p = await credentialAccess(c),
    response = await admin(p, `/s3/${p.ref}/credentials`)
  if (!response.ok) return relay(response)
  return c.json({ data: await response.json() })
})
projectStorage.post('/platform/storage/:ref/credentials', authenticate, async (c) => {
  const p = await credentialAccess(c, true),
    body = z.object({ description: z.string().min(3).max(2000) }).parse(await c.req.json())
  return relay(await admin(p, `/s3/${p.ref}/credentials`, 'POST', body))
})
projectStorage.delete('/platform/storage/:ref/credentials/:id', authenticate, async (c) => {
  const p = await credentialAccess(c, true),
    id = z.string().uuid().parse(c.req.param('id'))
  return relay(await admin(p, `/s3/${p.ref}/credentials`, 'DELETE', { id }))
})
projectStorage.get('/platform/storage/:ref/jwks', authenticate, async (c) => {
  const p = await credentialAccess(c),
    response = await admin(p, `/tenants/${p.ref}/jwks`)
  if (!response.ok) return relay(response)
  return c.json({ data: await response.json() })
})
projectStorage.post('/platform/storage/:ref/jwks/url-signing/standby', authenticate, async (c) => {
  const p = await credentialAccess(c, true),
    body = z.object({ type: z.enum(['HS512', 'ES256']) }).parse(await c.req.json())
  return relay(await admin(p, `/tenants/${p.ref}/jwks/url-signing/standby`, 'POST', body))
})
projectStorage.post(
  '/platform/storage/:ref/jwks/url-signing/standby/:kid/swap',
  authenticate,
  async (c) => {
    const p = await credentialAccess(c, true),
      kid = z.string().uuid().parse(c.req.param('kid'))
    return relay(
      await admin(p, `/tenants/${p.ref}/jwks/url-signing/standby/${kid}/swap`, 'POST', {})
    )
  }
)
projectStorage.put('/platform/storage/:ref/jwks/:kid', authenticate, async (c) => {
  const p = await credentialAccess(c, true),
    kid = z.string().uuid().parse(c.req.param('kid')),
    body = z.object({ active: z.boolean() }).parse(await c.req.json())
  return relay(await admin(p, `/tenants/${p.ref}/jwks/${kid}`, 'PUT', body))
})
projectStorage.post('/platform/storage/:ref/cdn/:action', authenticate, async (c) => {
  await authorize(c, true)
  if (!['purge-bucket', 'purge-object'].includes(c.req.param('action')))
    throw new HTTPException(404, { message: 'Storage action not found.' })
  throw new HTTPException(503, {
    message: 'A CDN is not connected to this project. Objects are served directly from Storage.',
  })
})

export { authorize as authorizeStorage, upstream as storageUpstream, relay as relayStorage }
