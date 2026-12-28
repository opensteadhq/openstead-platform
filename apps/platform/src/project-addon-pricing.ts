import { COMPUTE_SIZES, sizeSchema } from './project-compute-catalog.ts'
import { quotaLimits } from './quota-policy.ts'
import { quotaPrices, usageOveragesEnabled } from './quota-pricing.ts'

export const addonRates = {
  ci_micro: { cents: 900, name: 'Micro compute' },
  pitr_7: { cents: 1500, name: 'Point-in-time recovery (7 days)' },
  pitr_14: { cents: 2500, name: 'Point-in-time recovery (14 days)' },
  pitr_28: { cents: 4500, name: 'Point-in-time recovery (28 days)' },
  log_drain: { cents: 1000, name: 'Log drains' },
  replica: { cents: 1500, name: 'Read replicas' },
} as const
export type PaidAddon = keyof typeof addonRates

export function monthly(cents: number) {
  return {
    price: cents / 100,
    price_description: cents ? '$' + cents / 100 + ' / month' : 'Included in plan',
    price_interval: 'monthly',
    price_type: 'usage',
  }
}

export const recoveryVariants = ([7, 14, 28] as const).map((days) => ({
  identifier: 'pitr_' + days,
  name: days + ' days',
  meta: { backup_duration_days: days },
  ...monthly(addonRates[`pitr_${days}`].cents),
}))

export function computeAddons(size = 'nano', currentCents = 0) {
  const current = sizeSchema.parse(size)
  const variants = Object.entries(COMPUTE_SIZES).map(([name, allocation]) => ({
    identifier: 'ci_' + name,
    name: name[0].toUpperCase() + name.slice(1),
    ...monthly(name === 'micro' ? addonRates.ci_micro.cents : 0),
    meta: {
      cpu_cores: allocation.cpus,
      memory_gb: allocation.memory / 1024 ** 3,
      supported_cloud_providers: ['OPENSTEAD'],
      connections_direct: 40,
    },
  }))
  return {
    selected_addons: [
      {
        type: 'compute_instance',
        variant: {
          ...variants.find((v) => v.identifier === 'ci_' + current)!,
          ...monthly(currentCents),
        },
      },
    ],
    available_addons: [{ type: 'compute_instance', variants }],
  }
}

export function addonBilling(account: Record<string, unknown>) {
  const plan = account.billing_plan ?? 'free'
  if (plan !== 'free' && plan !== 'pro' && plan !== 'team') return undefined
  const overages = usageOveragesEnabled({ ...account, plan })
  return {
    plan,
    database_gb: quotaLimits[plan].DATABASE_SIZE / quotaPrices.DATABASE_SIZE.unit,
    database_overage: overages ? quotaPrices.DATABASE_SIZE.description : null,
    egress_overage: overages ? quotaPrices.EGRESS.description : null,
    log_drain: addonRates.log_drain.cents,
    sms_mfa: 'No platform fee. SMS provider charges may apply.',
    replica: addonRates.replica.cents,
  }
}

export function advancedMetrics(plan: string | undefined) {
  const paid = plan === 'pro' || plan === 'team'
  return {
    feature: { key: 'observability.dashboard_advanced_metrics', type: 'set' },
    hasAccess: paid,
    type: 'set',
    config: { enabled: paid, set: paid ? ['auth', 'database', 'edge_functions', 'realtime'] : [] },
  }
}
