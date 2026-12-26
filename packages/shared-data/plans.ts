export type PlanId = 'free' | 'pro' | 'team' | 'enterprise'

export interface PricingInformation {
  id: 'tier_free' | 'tier_pro' | 'tier_team' | 'tier_enterprise'
  planId: PlanId
  name: string
  nameBadge?: string
  costUnit?: string
  href: string
  priceLabel?: string
  priceMonthly: number | string
  warning?: string
  warningTooltip?: string
  description: string
  preface: string
  features: (string | string[])[]
  footer?: string
  cta: string
}

export const plans: PricingInformation[] = [
  {
    id: 'tier_free',
    planId: 'free',
    name: 'Free',
    nameBadge: '',
    costUnit: '/ month',
    href: 'https://app.openstead.tech/new?plan=free',
    priceLabel: '',
    priceMonthly: 0,
    description: 'Perfect for passion projects & simple websites.',
    preface: 'Get started with:',
    features: [
      'API access with usage limits',
      '1,000 monthly active users',
      ['500 MB database size', 'Shared CPU • 500 MB RAM'],
      ['5 GB egress'],
      ['5 GB cached egress'],
      '1 GB file storage',
      'Community support',
    ],
    footer: 'Free projects are paused after 1 week of inactivity.\nLimit of 1 active project.',
    cta: 'Start for Free',
  },
  {
    id: 'tier_pro',
    planId: 'pro',
    name: 'Pro',
    nameBadge: 'Most Popular',
    costUnit: '/ month',
    href: 'https://app.openstead.tech/new?plan=pro',
    priceLabel: 'From',
    priceMonthly: 29,
    description: 'For individual developers and small applications.',
    features: [
      '1 running project and 3 organization members',
      '2 GB database data per project',
      '20 GB file storage per organization',
      '20 GB delivered data per month',
      '10,000 monthly active users',
      '100 simultaneous Realtime connections',
      '1 million delivered Realtime messages per month',
      '1,000 authentication email requests per month',
      'Standard email support',
    ],
    footer: 'Paid beta. Usage caps apply. Shared regional compute. Taxes are additional.',
    preface: 'Everything in the Free Plan, plus:',
    cta: 'Get Started',
  },
  {
    id: 'tier_team',
    planId: 'team',
    name: 'Team',
    nameBadge: '',
    costUnit: '/ month',
    href: 'https://app.openstead.tech/new?plan=team',
    priceLabel: 'From',
    priceMonthly: 79,
    description: 'For small teams building customer-facing applications.',
    features: [
      '2 running projects and 10 organization members',
      '5 GB database data per project',
      '100 GB file storage per organization',
      '50 GB delivered data per month',
      '25,000 monthly active users',
      '250 simultaneous Realtime connections',
      '3 million delivered Realtime messages per month',
      '5,000 authentication email requests per month',
      'Priority email support during business hours',
    ],
    footer: 'Paid beta. Usage caps apply. Shared regional compute. Taxes are additional.',
    preface: 'Everything in the Pro Plan, plus:',
    cta: 'Get Started',
  },
  {
    id: 'tier_enterprise',
    planId: 'enterprise',
    name: 'Enterprise',
    href: 'https://forms.openstead.tech/enterprise',
    description: 'For large-scale applications running Internet scale workloads.',
    features: ['Technical Account Management', 'Custom Security Questionnaires'],
    priceLabel: '',
    priceMonthly: 'Custom',
    preface: 'Everything in the Team Plan, plus:',
    cta: 'Contact us',
  },
] as const
