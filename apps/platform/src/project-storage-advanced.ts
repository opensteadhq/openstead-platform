import { Hono } from 'hono'
import { z } from 'zod'
import { authenticate, type Env } from './security.ts'
import { authorizeStorage, storageUpstream, relayStorage } from './project-storage.ts'
export const projectStorageAdvanced = new Hono<Env>()
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/)
const bucketBody = z.object({ bucketName: name }).strict()
const segment = (value: string) => encodeURIComponent(name.parse(value))
projectStorageAdvanced.get('/platform/storage/:ref/vector-buckets', authenticate, async (c) =>
  relayStorage(
    await storageUpstream(await authorizeStorage(c), '/vector/ListVectorBuckets', 'POST', {})
  )
)
projectStorageAdvanced.post('/platform/storage/:ref/vector-buckets', authenticate, async (c) => {
  const p = await authorizeStorage(c, true),
    b = bucketBody.parse(await c.req.json())
  return relayStorage(
    await storageUpstream(p, '/vector/CreateVectorBucket', 'POST', {
      vectorBucketName: b.bucketName,
    })
  )
})
for (const [method, action] of [
  ['get', 'GetVectorBucket'],
  ['delete', 'DeleteVectorBucket'],
] as const)
  projectStorageAdvanced[method](
    '/platform/storage/:ref/vector-buckets/:id',
    authenticate,
    async (c) => {
      const p = await authorizeStorage(c, method === 'delete')
      const response = await storageUpstream(p, '/vector/' + action, 'POST', {
        vectorBucketName: name.parse(c.req.param('id')),
      })
      if (method === 'get' && response.ok) {
        const value = (await response.json()) as { vectorBucket: unknown }
        return c.json(value.vectorBucket)
      }
      return relayStorage(response)
    }
  )
projectStorageAdvanced.get(
  '/platform/storage/:ref/vector-buckets/:id/indexes',
  authenticate,
  async (c) => {
    const p = await authorizeStorage(c)
    const vectorBucketName = name.parse(c.req.param('id'))
    const response = await storageUpstream(p, '/vector/ListIndexes', 'POST', { vectorBucketName })
    if (!response.ok) return relayStorage(response)
    const list = z
      .object({ indexes: z.array(z.object({ indexName: name })), nextToken: z.string().optional() })
      .parse(await response.json())
    const indexes = []
    for (const index of list.indexes) {
      const detail = await storageUpstream(p, '/vector/GetIndex', 'POST', {
        vectorBucketName,
        indexName: index.indexName,
      })
      if (!detail.ok) return relayStorage(detail)
      const result = z.object({ index: z.record(z.unknown()) }).parse(await detail.json())
      indexes.push({ ...result.index, vectorBucketName })
    }
    return c.json({ indexes, ...(list.nextToken ? { nextToken: list.nextToken } : {}) })
  }
)
projectStorageAdvanced.post(
  '/platform/storage/:ref/vector-buckets/:id/indexes',
  authenticate,
  async (c) => {
    const p = await authorizeStorage(c, true),
      b = z
        .object({
          indexName: name,
          dataType: z.literal('float32'),
          dimension: z.number().int().min(1).max(4000),
          distanceMetric: z.enum(['cosine', 'euclidean']),
          metadataKeys: z.array(z.string().min(1).max(63)).max(10).optional(),
        })
        .strict()
        .parse(await c.req.json())
    const { metadataKeys, ...rest } = b
    return relayStorage(
      await storageUpstream(p, '/vector/CreateIndex', 'POST', {
        ...rest,
        vectorBucketName: name.parse(c.req.param('id')),
        ...(metadataKeys?.length
          ? { metadataConfiguration: { nonFilterableMetadataKeys: metadataKeys } }
          : {}),
      })
    )
  }
)
projectStorageAdvanced.delete(
  '/platform/storage/:ref/vector-buckets/:id/indexes/:index',
  authenticate,
  async (c) => {
    const p = await authorizeStorage(c, true)
    return relayStorage(
      await storageUpstream(p, '/vector/DeleteIndex', 'POST', {
        vectorBucketName: name.parse(c.req.param('id')),
        indexName: name.parse(c.req.param('index')),
      })
    )
  }
)
projectStorageAdvanced.get('/platform/storage/:ref/analytics-buckets', authenticate, async (c) => {
  const r = await storageUpstream(await authorizeStorage(c), '/iceberg/bucket')
  if (!r.ok) return relayStorage(r)
  return c.json({ data: await r.json() })
})
projectStorageAdvanced.post('/platform/storage/:ref/analytics-buckets', authenticate, async (c) => {
  const p = await authorizeStorage(c, true),
    b = bucketBody.parse(await c.req.json())
  return relayStorage(await storageUpstream(p, '/iceberg/bucket', 'POST', { name: b.bucketName }))
})
projectStorageAdvanced.delete(
  '/platform/storage/:ref/analytics-buckets/:id',
  authenticate,
  async (c) =>
    relayStorage(
      await storageUpstream(
        await authorizeStorage(c, true),
        '/iceberg/bucket/' + segment(c.req.param('id')),
        'DELETE'
      )
    )
)
projectStorageAdvanced.get(
  '/platform/storage/:ref/analytics-buckets/:id/namespaces',
  authenticate,
  async (c) => {
    const r = await storageUpstream(
      await authorizeStorage(c),
      `/iceberg/v1/${segment(c.req.param('id'))}/namespaces`
    )
    if (!r.ok) return relayStorage(r)
    const body = (await r.json()) as { namespaces: string[][] }
    return c.json({ data: body.namespaces.map((namespace) => ({ namespace })) })
  }
)
projectStorageAdvanced.post(
  '/platform/storage/:ref/analytics-buckets/:id/namespaces',
  authenticate,
  async (c) => {
    const p = await authorizeStorage(c, true),
      b = z
        .object({ namespace: name })
        .strict()
        .parse(await c.req.json())
    return relayStorage(
      await storageUpstream(p, `/iceberg/v1/${segment(c.req.param('id'))}/namespaces`, 'POST', {
        namespace: [b.namespace],
      })
    )
  }
)
projectStorageAdvanced.delete(
  '/platform/storage/:ref/analytics-buckets/:id/namespaces/:namespace',
  authenticate,
  async (c) =>
    relayStorage(
      await storageUpstream(
        await authorizeStorage(c, true),
        `/iceberg/v1/${segment(c.req.param('id'))}/namespaces/${segment(c.req.param('namespace'))}`,
        'DELETE'
      )
    )
)
projectStorageAdvanced.get(
  '/platform/storage/:ref/analytics-buckets/:id/namespaces/:namespace/tables',
  authenticate,
  async (c) => {
    const r = await storageUpstream(
      await authorizeStorage(c),
      `/iceberg/v1/${segment(c.req.param('id'))}/namespaces/${segment(c.req.param('namespace'))}/tables`
    )
    if (!r.ok) return relayStorage(r)
    const body = (await r.json()) as { identifiers: { namespace: string[]; name: string }[] }
    return c.json({ data: body.identifiers })
  }
)
projectStorageAdvanced.post(
  '/platform/storage/:ref/analytics-buckets/:id/namespaces/:namespace/tables',
  authenticate,
  async (c) => {
    const p = await authorizeStorage(c, true),
      b = z
        .object({
          name,
          fields: z
            .array(
              z
                .object({
                  id: z.number().int().positive(),
                  name,
                  type: z.enum([
                    'boolean',
                    'int',
                    'long',
                    'float',
                    'double',
                    'string',
                    'timestamp',
                    'date',
                    'time',
                    'timestamptz',
                    'uuid',
                    'binary',
                  ]),
                  required: z.boolean(),
                })
                .strict()
            )
            .min(1)
            .max(100),
        })
        .strict()
        .parse(await c.req.json())
    const r = await storageUpstream(
      p,
      `/iceberg/v1/${segment(c.req.param('id'))}/namespaces/${segment(c.req.param('namespace'))}/tables`,
      'POST',
      { name: b.name, schema: { type: 'struct', 'schema-id': 0, fields: b.fields } }
    )
    if (!r.ok) return relayStorage(r)
    const body = (await r.json()) as { metadata: unknown }
    return c.json(body.metadata)
  }
)
projectStorageAdvanced.delete(
  '/platform/storage/:ref/analytics-buckets/:id/namespaces/:namespace/tables/:table',
  authenticate,
  async (c) =>
    relayStorage(
      await storageUpstream(
        await authorizeStorage(c, true),
        `/iceberg/v1/${segment(c.req.param('id'))}/namespaces/${segment(c.req.param('namespace'))}/tables/${segment(c.req.param('table'))}`,
        'DELETE'
      )
    )
)
