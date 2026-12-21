import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect } from 'node:http2'
import { isIP, connect as connectTCP } from 'node:net'
import { connect as connectTLS } from 'node:tls'
import { gzipSync } from 'node:zlib'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { config } from './config.ts'

const blockedHeader =
  /^(host|connection|content-length|transfer-encoding|upgrade|proxy-.*|te|trailer|content-encoding|x-openstead-.*)$/i
export const drainConfigSchema = z
  .object({
    url: z.string().url().max(2048),
    http: z.enum(['http1', 'http2']).default('http2'),
    gzip: z.boolean().default(true),
    headers: z
      .record(
        z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/),
        z
          .string()
          .max(4096)
          .regex(/^[^\r\n\0]*$/)
      )
      .default({}),
  })
  .strict()
  .superRefine((v, ctx) => {
    const names = Object.keys(v.headers)
    if (
      names.length > 20 ||
      new Set(names.map((n) => n.toLowerCase())).size !== names.length ||
      names.some((n) => blockedHeader.test(n))
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Use up to 20 unique custom headers without reserved transport headers.',
        path: ['headers'],
      })
  })
export type DrainConfig = z.infer<typeof drainConfigSchema>
const key = createHash('sha256')
  .update('openstead-audit-drains\0' + config.AUTH_JWT_SECRET)
  .digest()
export function sealDrainConfig(value: DrainConfig) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
}
export function openDrainConfig(value: string): DrainConfig {
  const bytes = Buffer.from(value, 'base64'),
    decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAuthTag(bytes.subarray(12, 28))
  return drainConfigSchema.parse(
    JSON.parse(
      Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')
    )
  )
}
export const MASKED_HEADER = '********'
export function maskedDrainConfig(value: DrainConfig) {
  return {
    ...value,
    headers: Object.fromEntries(Object.keys(value.headers).map((k) => [k, MASKED_HEADER])),
  }
}

// Only globally routable IPv4 destinations are accepted. DNS is pinned on each delivery,
// so a later lookup or redirect cannot turn a public endpoint into an internal request.
function isPublicIPv4(address: string) {
  if (isIP(address) !== 4) return false
  const [a, b] = address.split('.').map(Number)
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && [0, 168].includes(b)) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && [18, 19, 51].includes(b)) ||
    (a === 203 && b === 0)
  )
}
export async function resolveDrainTarget(raw: string) {
  const url = new URL(raw)
  const local =
    config.NODE_ENV !== 'production' &&
    url.protocol === 'http:' &&
    url.hostname === '127.0.0.1' &&
    url.port === '8094'
  if (
    url.username ||
    url.password ||
    url.hash ||
    (!local && (url.protocol !== 'https:' || (url.port && url.port !== '443')))
  )
    throw new HTTPException(400, {
      message: 'Use a public HTTPS endpoint on port 443 without URL credentials or fragments.',
    })
  if (local) return { url, address: '127.0.0.1' }
  if (
    url.hostname.endsWith('.') ||
    url.hostname === 'localhost' ||
    url.hostname.endsWith('.localhost') ||
    url.hostname.endsWith('.local')
  )
    throw new HTTPException(400, { message: 'Private network destinations are not permitted.' })
  const addresses = await lookup(url.hostname, { all: true, family: 4 }).catch(() => [])
  if (!addresses.length || addresses.some((a) => !isPublicIPv4(a.address)))
    throw new HTTPException(400, { message: 'Destination must resolve to a public IPv4 address.' })
  return { url, address: addresses[0].address }
}
export async function deliverAuditBatch(
  destination: DrainConfig,
  events: unknown[],
  deliveryId: string
) {
  const { url, address } = await resolveDrainTarget(destination.url)
  const raw = Buffer.from(JSON.stringify(events)),
    body = destination.gzip ? gzipSync(raw) : raw
  const headers: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(destination.headers).map(([k, v]) => [k.toLowerCase(), v])
    ),
    'content-type': 'application/json',
    'user-agent': 'Openstead-Audit-Drain/1.0',
    'x-openstead-delivery-id': deliveryId,
    ...(destination.gzip ? { 'content-encoding': 'gzip' } : {}),
  }
  const pinnedLookup: import('node:net').LookupFunction = (_hostname, _options, callback) =>
    callback(null, address, 4)
  if (destination.http === 'http2') {
    await new Promise<void>((resolve, reject) => {
      const client = connect(url.origin, {
          createConnection: () =>
            url.protocol === 'https:'
              ? connectTLS({
                  host: address,
                  port: 443,
                  servername: url.hostname,
                  ALPNProtocols: ['h2'],
                })
              : connectTCP({ host: address, port: Number(url.port) }),
        }),
        timer = setTimeout(() => {
          client.destroy()
          reject(Error('timeout'))
        }, 5000)
      const finish = (error?: Error) => {
        clearTimeout(timer)
        client.destroy()
        error ? reject(error) : resolve()
      }
      client.once('error', finish)
      client.once('connect', () => {
        const stream = client.request({
          ':method': 'POST',
          ':path': url.pathname + url.search,
          ...headers,
        })
        stream.once('error', finish)
        stream.once('response', (h) =>
          finish(
            Number(h[':status']) >= 200 && Number(h[':status']) < 300
              ? undefined
              : Error('rejected')
          )
        )
        stream.end(body)
      })
    })
  } else {
    await new Promise<void>((resolve, reject) => {
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
        url,
        { method: 'POST', headers, lookup: pinnedLookup, family: 4, timeout: 5000 },
        (res) => {
          const ok = !!res.statusCode && res.statusCode >= 200 && res.statusCode < 300
          res.destroy()
          ok ? resolve() : reject(Error('rejected'))
        }
      )
      req.once('error', reject)
      req.once('timeout', () => req.destroy(Error('timeout')))
      req.end(body)
    })
  }
}
