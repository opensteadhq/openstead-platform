import { dashboardOrigins } from './dashboard-origins.ts'
import { z } from 'zod'

export const config = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']),
    PORT: z.coerce.number().int().min(1).default(8083),
    HOST: z
      .string()
      .min(1)
      .default(process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1'),
    SITE_URL: z.string().url(),
    AUTH_URL: z.string().url(),
    AUTH_ISSUER: z.string().url(),
    DATABASE_URL: z.string().min(1),
    AUTH_JWT_SECRET: z.string().min(64),
    SMTP_HOST: z.string().min(1),
    SMTP_PORT: z.coerce.number().int(),
    MAIL_FROM: z.string().min(1),
  })
  .parse(process.env)

if (config.NODE_ENV === 'production' && new URL(config.SITE_URL).protocol !== 'https:') {
  throw new Error('Production requires an HTTPS account site.')
}

export const allowedDashboardOrigins = dashboardOrigins(
  config.SITE_URL,
  process.env.OPENSTEAD_DUAL_DASHBOARD === 'true'
)
