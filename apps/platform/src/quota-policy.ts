import { z } from 'zod'
export const quotaMetric = z.enum([
  'EGRESS',
  'CACHED_EGRESS',
  'REALTIME_PEAK_CONNECTIONS',
  'FUNCTION_EXECUTION_DURATION',
  'FUNCTION_INVOCATIONS',
  'DATABASE_SIZE',
  'STORAGE_SIZE',
  'MONTHLY_ACTIVE_USERS',
  'AUTH_EMAILS',
  'REALTIME_MESSAGES',
])
export type QuotaMetric = z.infer<typeof quotaMetric>
export const quotaLimits = {
  free: {
    EGRESS: 5e9,
    CACHED_EGRESS: 5e9,
    REALTIME_PEAK_CONNECTIONS: 100,
    FUNCTION_EXECUTION_DURATION: 10 * 3600000000,
    FUNCTION_INVOCATIONS: 500000,
    DATABASE_SIZE: 500e6,
    STORAGE_SIZE: 1e9,
    MONTHLY_ACTIVE_USERS: 1000,
    AUTH_EMAILS: 100,
    REALTIME_MESSAGES: 100000,
  },
  pro: {
    EGRESS: 20e9,
    CACHED_EGRESS: 20e9,
    REALTIME_PEAK_CONNECTIONS: 500,
    FUNCTION_EXECUTION_DURATION: 100 * 3600000000,
    FUNCTION_INVOCATIONS: 2000000,
    DATABASE_SIZE: 2e9,
    STORAGE_SIZE: 20e9,
    MONTHLY_ACTIVE_USERS: 10000,
    AUTH_EMAILS: 1000,
    REALTIME_MESSAGES: 1000000,
  },
  team: {
    EGRESS: 50e9,
    CACHED_EGRESS: 50e9,
    REALTIME_PEAK_CONNECTIONS: 2000,
    FUNCTION_EXECUTION_DURATION: 500 * 3600000000,
    FUNCTION_INVOCATIONS: 2000000,
    DATABASE_SIZE: 5e9,
    STORAGE_SIZE: 100e9,
    MONTHLY_ACTIVE_USERS: 25000,
    AUTH_EMAILS: 5000,
    REALTIME_MESSAGES: 3000000,
  },
} as const
export function quotaPeriod(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1))
}
export function quotaDecision(
  plan: string,
  spendCap: boolean,
  metric: QuotaMetric,
  quantity: number
) {
  const limits =
    plan === 'free'
      ? quotaLimits.free
      : plan === 'pro'
        ? quotaLimits.pro
        : plan === 'team'
          ? quotaLimits.team
          : null
  if (!limits) throw new Error('Configure quota limits for this billing plan.')
  const limit = limits[metric],
    ratio = quantity / limit
  return {
    limit,
    ratio,
    blocked: (plan === 'free' || spendCap) && quantity >= limit,
    threshold: ratio >= 1 ? 100 : ratio >= 0.8 ? 80 : 0,
  }
}
