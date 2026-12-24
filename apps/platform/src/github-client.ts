import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  timingSafeEqual,
  randomBytes,
} from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { config } from './config.ts'
export const githubSettings = z
  .object({
    OPENSTEAD_GITHUB_APP_SLUG: z
      .string()
      .regex(/^[a-z0-9-]+$/)
      .default('openstead-cloud'),
    OPENSTEAD_GITHUB_CLIENT_ID: z.string().optional(),
    OPENSTEAD_GITHUB_CLIENT_SECRET: z.string().optional(),
    OPENSTEAD_GITHUB_WEBHOOK_SECRET: z.string().min(32).optional(),
  })
  .parse(process.env)
const key = createHash('sha256')
  .update('openstead-github-integration\0' + config.AUTH_JWT_SECRET)
  .digest()
export function sealGitHubToken(value: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv),
    body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
}
export function openGitHubToken(value: string) {
  const data = Buffer.from(value, 'base64'),
    cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
  cipher.setAuthTag(data.subarray(12, 28))
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString()
}
export function validGitHubSignature(
  body: Uint8Array,
  signature: string | undefined,
  secret: string
) {
  if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false
  const expected = createHmac('sha256', secret).update(body).digest(),
    received = Buffer.from(signature.slice(7), 'hex')
  return timingSafeEqual(expected, received)
}
export async function githubRequest(
  path: string,
  token: string,
  options: { method?: string; body?: unknown } = {}
) {
  if (!path.startsWith('/') || path.startsWith('//')) throw Error('Invalid GitHub resource')
  const response = await fetch('https://api.github.com' + path, {
    method: options.method ?? 'GET',
    headers: {
      authorization: 'Bearer ' + token,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'content-type': 'application/json',
      'user-agent': 'Openstead',
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok)
    throw new HTTPException(response.status === 404 ? 404 : response.status === 401 ? 401 : 502, {
      message:
        response.status === 404
          ? 'The GitHub resource is unavailable to this installation.'
          : response.status === 401
            ? 'Reconnect your GitHub account to continue.'
            : 'GitHub could not complete this operation.',
    })
  return response.status === 204 ? null : response.json()
}
export const githubUser = z.object({ id: z.number().int(), login: z.string() })
export const githubInstallations = z.object({
  installations: z.array(
    z.object({
      id: z.number().int(),
      app_slug: z.string(),
      suspended_at: z.string().nullable().optional(),
    })
  ),
})
export const githubRepository = z.object({
  id: z.number().int(),
  full_name: z.string(),
  default_branch: z.string(),
})
export const githubRepositories = z.object({ repositories: z.array(githubRepository) })
export async function githubTokenExchange(body: Record<string, string>) {
  if (!githubSettings.OPENSTEAD_GITHUB_CLIENT_ID || !githubSettings.OPENSTEAD_GITHUB_CLIENT_SECRET)
    throw new HTTPException(503, {
      message: 'Configure the Openstead GitHub App credentials to enable repository integration.',
    })
  const response = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({
      ...body,
      client_id: githubSettings.OPENSTEAD_GITHUB_CLIENT_ID,
      client_secret: githubSettings.OPENSTEAD_GITHUB_CLIENT_SECRET,
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
  const result = z
    .object({
      access_token: z.string().min(1),
      expires_in: z.number().positive().optional(),
      refresh_token: z.string().optional(),
      refresh_token_expires_in: z.number().positive().optional(),
    })
    .safeParse(await response.json())
  if (!response.ok || !result.success)
    throw new HTTPException(400, {
      message: 'GitHub authorization expired or was declined. Connect GitHub again.',
    })
  return result.data
}
