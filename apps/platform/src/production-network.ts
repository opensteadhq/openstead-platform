import { z } from 'zod'

const endpoint = z
  .string()
  .url()
  .transform((value, ctx) => {
    const url = new URL(value)
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Use an origin without credentials or a path.',
      })
      return z.NEVER
    }
    return url.origin
  })

export function readProductionNetwork(env: NodeJS.ProcessEnv) {
  const settings = z
    .object({
      OPENSTEAD_SERVICE_ROLE: z.enum(['standalone', 'control', 'runtime']).default('standalone'),
      OPENSTEAD_RUNTIME_ORIGIN: endpoint.optional(),
      OPENSTEAD_RUNTIME_TOKEN: z.string().min(64).max(256).optional(),
      OPENSTEAD_PUBLIC_API_URL: endpoint.default('http://localhost:8083'),
      OPENSTEAD_RUNTIME_REGION: z
        .string()
        .regex(/^[a-z0-9-]+$/)
        .default('local'),
      OPENSTEAD_RUNTIME_REGION_NAME: z
        .string()
        .min(1)
        .max(100)
        .default('Openstead development runtime (this computer)'),
    })
    .parse(env)
  if (settings.OPENSTEAD_SERVICE_ROLE === 'control' && !settings.OPENSTEAD_RUNTIME_ORIGIN)
    throw Error('The control service requires a runtime origin.')
  if (settings.OPENSTEAD_SERVICE_ROLE !== 'standalone' && !settings.OPENSTEAD_RUNTIME_TOKEN)
    throw Error('Split services require a runtime authentication token.')
  if (env.NODE_ENV === 'production') {
    if (new URL(settings.OPENSTEAD_PUBLIC_API_URL).protocol !== 'https:')
      throw Error('Production requires an HTTPS public API origin.')
    if (
      settings.OPENSTEAD_RUNTIME_ORIGIN &&
      new URL(settings.OPENSTEAD_RUNTIME_ORIGIN).protocol !== 'https:'
    )
      throw Error('Production runtime traffic requires HTTPS.')
    if (
      settings.OPENSTEAD_SERVICE_ROLE === 'standalone' &&
      (env.OPENSTEAD_PROJECT_PROVISIONER ?? 'disabled') !== 'disabled'
    )
      throw Error('Production provisioning requires a dedicated runtime service.')
  }
  return settings
}

export const productionNetwork = readProductionNetwork(process.env)
export const publicProjectUrl = (ref: string, service: string) =>
  `${productionNetwork.OPENSTEAD_PUBLIC_API_URL}/project/${z
    .string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)}/${service}/v1`

export const isRuntimePath = (path: string) =>
  /^\/(?:platform|v1)\/projects(?:\/|$)/.test(path) ||
  /^\/platform\/(?:pg-meta|auth|storage|realtime)\/[a-f0-9]{20}(?:\/|$)/.test(path) ||
  /^\/platform\/backup-downloads\/[a-f0-9]+$/.test(path) ||
  /^\/v2\/projects\/[a-f0-9]{20}\/compute(?:\/|$)/.test(path) ||
  /^\/v2\/compute-uploads\/[a-zA-Z0-9_-]+$/.test(path) ||
  /^\/project\/[a-f0-9]{20}(?:\/|$)/.test(path)
