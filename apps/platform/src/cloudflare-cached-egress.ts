import { timingSafeEqual } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { consumeQuota } from './quota-consumption.ts'
import { productionNetwork } from './production-network.ts'

const record = z.object({
  RayID: z.string().regex(/^[a-f0-9]{16,32}$/i),
  ParentRayID: z.string(),
  ClientRequestHost: z.string(),
  ClientRequestPath: z.string(),
  ClientRequestMethod: z.string(),
  ClientRequestSource: z.string(),
  CacheCacheStatus: z.string(),
  OriginResponseStatus: z.number().int(),
  EdgeResponseStatus: z.number().int(),
  EdgeResponseBodyBytes: z.number().int().nonnegative().safe(),
  EdgeEndTimestamp: z.string().datetime(),
})

export function cachedEgressEvent(input: unknown, domain: string) {
  const parsed = record.safeParse(input)
  if (!parsed.success) return null
  const r = parsed.data
  const host = r.ClientRequestHost.toLowerCase()
  if (!host.endsWith('.' + domain)) return null
  const ref = host.slice(0, -domain.length - 1)
  if (!/^[a-f0-9]{20}$/.test(ref) || r.ParentRayID || r.ClientRequestSource !== 'eyeball' ||
      r.ClientRequestMethod !== 'GET' || !r.ClientRequestPath.startsWith('/storage/v1/object/public/') ||
      r.CacheCacheStatus !== 'hit' || r.OriginResponseStatus !== 0 ||
      ![200,206].includes(r.EdgeResponseStatus) || !r.EdgeResponseBodyBytes) return null
  return { ref, id: 'cf-cache-' + r.RayID.toLowerCase(), bytes: r.EdgeResponseBodyBytes, at: new Date(r.EdgeEndTimestamp) }
}

export const cloudflareCachedEgress = new Hono()
cloudflareCachedEgress.post('/platform/internal/cloudflare/cached-egress', async c => {
  const secret = process.env.OPENSTEAD_CLOUDFLARE_LOGPUSH_SECRET
  const supplied = c.req.header('authorization') ?? ''
  const expected = Buffer.from('Bearer ' + (secret ?? ''))
  const received = Buffer.from(supplied)
  if (!secret || secret.length < 32 || received.length !== expected.length || !timingSafeEqual(received, expected))
    throw new HTTPException(401)
  const domain = productionNetwork.OPENSTEAD_PROJECT_DOMAIN
  if (!domain) throw new HTTPException(503)
  const max = 8 * 1024 * 1024
  const reader = c.req.raw.body?.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  if (reader) {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      length += part.value.length
      if (length > max) { await reader.cancel(); throw new HTTPException(413) }
      chunks.push(part.value)
    }
  }
  let body: Buffer = Buffer.concat(chunks)
  try {
    if (body[0] === 0x1f && body[1] === 0x8b) body = gunzipSync(body, { maxOutputLength: max })
  } catch { throw new HTTPException(400) }
  const events = body.toString('utf8').split('\n').filter(line => line.trim())
  for (const line of events) {
    let input: unknown
    try { input = JSON.parse(line) } catch { throw new HTTPException(400) }
    const event = cachedEgressEvent(input, domain)
    if (!event || event.at.getTime() > Date.now() + 60_000 || event.at.getTime() < Date.now() - 7 * 86400000) continue
    try { await consumeQuota(event.ref, 'CACHED_EGRESS', event.bytes, event.id, event.at) }
    catch (error) { if (!(error instanceof HTTPException && error.status === 404)) throw error }
  }
  return c.json({ received: true })
})
