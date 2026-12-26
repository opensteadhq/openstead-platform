import { cn, Separator } from 'ui'
import { Admonition } from 'ui-patterns/Admonition'
import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderMeta,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'

import PaymentMethods from '../../Billing/Payment/PaymentMethods/PaymentMethods'
import { InvoicesSection } from '../InvoicesSettings/InvoicesSection'
import BillingBreakdown from './BillingBreakdown/BillingBreakdown'
import { BillingCustomerData } from './BillingCustomerData/BillingCustomerData'
import BillingEmail from './BillingEmail'
import { CostControl } from './CostControl/CostControl'
import CreditBalance from './CreditBalance'
import Subscription from './Subscription/Subscription'
import { useOrgSubscriptionQuery } from '@/data/subscriptions/org-subscription-query'
import { useIsFeatureEnabled } from '@/hooks/misc/useIsFeatureEnabled'
import { useSelectedOrganizationQuery } from '@/hooks/misc/useSelectedOrganization'
import { STRIPE_PUBLIC_KEY } from '@/lib/constants'
import { MANAGED_BY } from '@/lib/constants/infrastructure'

export const BillingSettings = () => {
  const {
    billingAccountData: isBillingAccountDataEnabledOnProfileLevel,
    billingPaymentMethods: isBillingPaymentMethodsEnabledOnProfileLevel,
    billingCredits: isBillingCreditsEnabledOnProfileLevel,
    billingInvoices: isBillingInvoicesEnabledOnProfileLevel,
  } = useIsFeatureEnabled([
    'billing:account_data',
    'billing:payment_methods',
    'billing:credits',
    'billing:invoices',
  ])

  const { data: org } = useSelectedOrganizationQuery()
  const { data: subscription } = useOrgSubscriptionQuery({ orgSlug: org?.slug })
  const isNotOrgWithPartnerBilling = !subscription?.billing_via_partner
  const isStripeOrg = org?.managed_by === MANAGED_BY.STRIPE_PROJECTS

  const billingAccountDataEnabled =
    isBillingAccountDataEnabledOnProfileLevel && isNotOrgWithPartnerBilling
  const billingPaymentMethodsEnabled =
    isBillingPaymentMethodsEnabledOnProfileLevel && (isNotOrgWithPartnerBilling || isStripeOrg)

  if (!STRIPE_PUBLIC_KEY) {
    return (
      <>
        <PageHeader>
          <PageHeaderMeta>
            <PageHeaderSummary>
              <PageHeaderTitle>Billing</PageHeaderTitle>
            </PageHeaderSummary>
          </PageHeaderMeta>
        </PageHeader>
        <PageContainer>
          <Admonition
            type="default"
            title="Billing setup is pending"
            description="Your current plan remains active. Return to Usage to review your organization's usage."
          />
        </PageContainer>
      </>
    )
  }

  return (
    <>
      <PageHeader>
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>Billing</PageHeaderTitle>
          </PageHeaderSummary>
        </PageHeaderMeta>
      </PageHeader>

      <PageContainer id="subscription" className={cn('[&>div]:pt-0!')}>
        <Subscription />
      </PageContainer>

      <Separator />

      <PageContainer id="cost-control">
        {process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true' ? (
          <Admonition
            type="default"
            title="Usage caps are enabled"
            description="Paid beta plans stop additional usage at their allowances. Automatic overage charges are unavailable. Review Usage or upgrade your plan before reaching a limit."
          />
        ) : (
          <CostControl />
        )}
      </PageContainer>

      <Separator />

      {org && org.plan.id !== 'free' && (
        <PageContainer id="breakdown">
          <BillingBreakdown />
        </PageContainer>
      )}

      {isBillingInvoicesEnabledOnProfileLevel && (
        <>
          <Separator />
          <PageContainer id="invoices">
            <InvoicesSection />
          </PageContainer>
        </>
      )}

      {billingPaymentMethodsEnabled && (
        <>
          <Separator />

          <PageContainer id="payment-methods">
            <PaymentMethods />
          </PageContainer>
        </>
      )}

      {isBillingCreditsEnabledOnProfileLevel && (
        <>
          <Separator />

          <PageContainer id="credits-balance">
            <CreditBalance />
          </PageContainer>
        </>
      )}

      {billingAccountDataEnabled && (
        <>
          <Separator />

          <PageContainer id="email">
            <BillingEmail />
          </PageContainer>

          <Separator />

          <PageContainer id="address">
            <BillingCustomerData />
          </PageContainer>
        </>
      )}
    </>
  )
}
