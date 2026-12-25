import { z } from 'zod'
export const quotaMetric = z.enum([
  'EGRESS',
  'FUNCTION_INVOCATIONS',
  'DATABASE_SIZE',
  'STORAGE_SIZE',
  'MONTHLY_ACTIVE_USERS',
])
export type QuotaMetric = z.infer<typeof quotaMetric>
export const quotaLimits = {
  free: {
    EGRESS: 5e9,
    FUNCTION_INVOCATIONS: 500000,
    DATABASE_SIZE: 500e6,
    STORAGE_SIZE: 1e9,
    MONTHLY_ACTIVE_USERS: 50000,
  },
  pro: {
    EGRESS: 250e9,
    FUNCTION_INVOCATIONS: 2000000,
    DATABASE_SIZE: 8e9,
    STORAGE_SIZE: 100e9,
    MONTHLY_ACTIVE_USERS: 100000,
  },
  team: {
    EGRESS: 250e9,
    FUNCTION_INVOCATIONS: 2000000,
    DATABASE_SIZE: 8e9,
    STORAGE_SIZE: 100e9,
    MONTHLY_ACTIVE_USERS: 100000,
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
