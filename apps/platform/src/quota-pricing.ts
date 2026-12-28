import { quotaDecision, type QuotaMetric } from './quota-policy.ts'

// Prices in USD per API usage unit (GB for byte metrics, count otherwise).
export const quotaPrices: Record<QuotaMetric, { price: number; unit: number; description: string }> = {
  CACHED_EGRESS: { price: 0.03, unit: 1e9, description: '$0.03 per GB' },
  REALTIME_PEAK_CONNECTIONS: { price: 0.01, unit: 1, description: '$10 per thousand peak connections' },
  FUNCTION_EXECUTION_DURATION: { price: 0.06, unit: 3600000000, description: '$0.06 per GB-hour' },
  EGRESS: { price: 0.08, unit: 1e9, description: '$0.08 per GB' },
  DATABASE_SIZE: { price: 0.15, unit: 1e9, description: '$0.15 per GB per month' },
  STORAGE_SIZE: { price: 0.025, unit: 1e9, description: '$0.025 per GB per month' },
  MONTHLY_ACTIVE_USERS: { price: 0.003, unit: 1, description: '$0.003 per user' },
  FUNCTION_INVOCATIONS: { price: 0.000002, unit: 1, description: '$2 per million invocations' },
  REALTIME_MESSAGES: { price: 0.0000025, unit: 1, description: '$2.50 per million messages' },
  AUTH_EMAILS: { price: 0.001, unit: 1, description: '$1 per thousand emails' },
}

export function overageCost(plan: string, metric: QuotaMetric, quantity: number) {
  const { limit } = quotaDecision(plan, true, metric, quantity)
  const { price, unit } = quotaPrices[metric]
  return Math.max(0, quantity - limit) / unit * price
}

export function usageOveragesEnabled(account: Record<string, unknown>) {
  return (account.plan === 'pro' || account.plan === 'team') &&
    account.spend_cap === false && account.overage_enabled === true &&
    account.subscription_status === 'active' && !!account.stripe_customer_id
}

export function incrementalOverageCost(plan: string, metric: QuotaMetric, previous: number, added: number) {
  return overageCost(plan, metric, previous + added) - overageCost(plan, metric, previous)
}
