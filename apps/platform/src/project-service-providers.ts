import { z } from 'zod'

const line = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[^\r\n\0]+$/)
const hostname = z.string().regex(/^[a-z0-9.-]+$/)

export function projectServiceProviders(env: NodeJS.ProcessEnv = process.env) {
  const smtp = env.OPENSTEAD_PROJECT_SMTP_HOST
    ? z
        .object({
          host: hostname,
          port: z.coerce
            .number()
            .int()
            .refine((v) => v === 587),
          user: line,
          password: line,
          from: z.string().email(),
        })
        .parse({
          host: env.OPENSTEAD_PROJECT_SMTP_HOST,
          port: env.OPENSTEAD_PROJECT_SMTP_PORT,
          user: env.OPENSTEAD_PROJECT_SMTP_USER,
          password: env.OPENSTEAD_PROJECT_SMTP_PASSWORD,
          from: env.OPENSTEAD_PROJECT_SMTP_FROM,
        })
    : undefined
  const r2 = env.OPENSTEAD_R2_ENDPOINT
    ? z
        .object({
          endpoint: z
            .string()
            .url()
            .refine((value) => {
              const u = new URL(value)
              return (
                u.protocol === 'https:' &&
                /^[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/.test(u.hostname) &&
                !u.port &&
                !u.username &&
                !u.password &&
                u.pathname === '/' &&
                !u.search &&
                !u.hash
              )
            }),
          bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
          accessKey: line,
          secretKey: line,
        })
        .parse({
          endpoint: env.OPENSTEAD_R2_ENDPOINT,
          bucket: env.OPENSTEAD_R2_BUCKET,
          accessKey: env.OPENSTEAD_R2_ACCESS_KEY_ID,
          secretKey: env.OPENSTEAD_R2_SECRET_ACCESS_KEY,
        })
    : undefined
  if (smtp && smtp.host !== 'smtp.resend.com')
    throw Error('The managed email provider must use Resend.')
  return { smtp, r2 }
}

export function r2StorageEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const { r2 } = projectServiceProviders(env)
  if (!r2) return {}
  return {
    STORAGE_BACKEND: 's3',
    GLOBAL_S3_BUCKET: r2.bucket,
    STORAGE_S3_BUCKET: r2.bucket,
    STORAGE_S3_ENDPOINT: r2.endpoint,
    STORAGE_S3_FORCE_PATH_STYLE: 'true',
    STORAGE_S3_REGION: 'auto',
    // R2 rejects the object tags written by the TUS store.
    TUS_ALLOW_S3_TAGS: 'false',
    STORAGE_S3_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED',
    STORAGE_S3_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED',
    AWS_ACCESS_KEY_ID: r2.accessKey,
    AWS_SECRET_ACCESS_KEY: r2.secretKey,
    AWS_EC2_METADATA_DISABLED: 'true',
  }
}

export function managedSmtpEnvironment(
  customHost: string,
  env: NodeJS.ProcessEnv = process.env,
  limits = { rate: 30, frequency: 60 }
): Record<string, string> {
  const { smtp } = projectServiceProviders(env)
  if (customHost || !smtp) return {}
  return {
    GOTRUE_SMTP_HOST: smtp.host,
    GOTRUE_SMTP_PORT: String(smtp.port),
    GOTRUE_SMTP_USER: smtp.user,
    GOTRUE_SMTP_PASS: smtp.password,
    GOTRUE_SMTP_ADMIN_EMAIL: smtp.from,
    GOTRUE_SMTP_SENDER_NAME: 'Openstead',
    GOTRUE_RATE_LIMIT_EMAIL_SENT: String(Math.min(limits.rate, 30)),
    GOTRUE_SMTP_MAX_FREQUENCY: String(Math.max(limits.frequency, 60)) + 's',
  }
}
