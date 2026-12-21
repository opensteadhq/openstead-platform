import { createHmac, createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { z } from 'zod'
import { config } from './config.ts'
import { drainConfigSchema, resolveDrainTarget } from './audit-drain-delivery.ts'

export const webhookSigningSecretSchema = z
  .string()
  .max(128)
  .regex(/^whsec_[A-Za-z0-9+/]+={0,2}$/)
  .refine((value) => {
    const encoded = value.slice(6),
      bytes = Buffer.from(encoded, 'base64')
    return bytes.length >= 24 && bytes.length <= 64 && bytes.toString('base64') === encoded
  }, 'Use a whsec_ secret containing 24 to 64 base64-encoded random bytes.')

const secretSchema = z.object({
  signing_secret: z.string().min(32).max(256),
  custom_headers: z.record(z.string(), z.string()),
})
export type WebhookSecrets = z.infer<typeof secretSchema>
const key = createHash('sha256')
  .update('openstead-platform-webhooks\0' + config.AUTH_JWT_SECRET)
  .digest()
export function sealWebhookSecrets(value: WebhookSecrets) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
}
export function openWebhookSecrets(value: string) {
  const bytes = Buffer.from(value, 'base64'),
    decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAuthTag(bytes.subarray(12, 28))
  return secretSchema.parse(
    JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString())
  )
}
export function validateWebhookHeaders(headers: Record<string, string>) {
  drainConfigSchema.parse({ url: 'https://example.com', headers })
  if (Object.keys(headers).some((name) => /^webhook-/i.test(name)))
    throw Error('Reserved webhook signing headers cannot be overridden.')
  return headers
}
export async function sendPlatformWebhook(
  urlValue: string,
  secrets: WebhookSecrets,
  event: { id: string; type: string; timestamp: string; payload: Record<string, unknown> }
) {
  const { url, address } = await resolveDrainTarget(urlValue)
  const body = JSON.stringify(event),
    timestamp = Math.floor(Date.now() / 1000).toString()
  const signature = createHmac('sha256', Buffer.from(secrets.signing_secret.slice(6), 'base64'))
    .update(`${event.id}.${timestamp}.${body}`)
    .digest('base64')
  const headers = {
    ...secrets.custom_headers,
    'content-type': 'application/json',
    'user-agent': 'Openstead-Webhooks/1.0',
    'webhook-id': event.id,
    'webhook-timestamp': timestamp,
    'webhook-signature': 'v1,' + signature,
  }
  return await new Promise<{ code: number; headers: Record<string, string>; body: string }>(
    (resolve) => {
      const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
        url,
        {
          method: 'POST',
          headers,
          family: 4,
          lookup: (_name, _options, callback) => callback(null, address, 4),
        },
        (res) => {
          const chunks: Buffer[] = []
          let length = 0
          const finish = () => {
            clearTimeout(timer)
            res.destroy()
            resolve({
              code: res.statusCode ?? 0,
              headers: Object.fromEntries(
                ['content-type', 'retry-after'].flatMap((k) =>
                  typeof res.headers[k] === 'string' ? [[k, res.headers[k]]] : []
                )
              ),
              body: Buffer.concat(chunks).toString('utf8').slice(0, 8192),
            })
          }
          res.on('data', (chunk) => {
            const bytes = Buffer.from(chunk)
            chunks.push(bytes.subarray(0, Math.max(0, 8192 - length)))
            length += bytes.length
            if (length >= 8192) finish()
          })
          res.once('end', finish)
          res.once('error', finish)
        }
      )
      const timer = setTimeout(() => req.destroy(Error('Delivery timed out')), 5000)
      req.once('error', () => {
        clearTimeout(timer)
        resolve({ code: 0, headers: {}, body: 'Connection failed or timed out.' })
      })
      req.end(body)
    }
  )
}
