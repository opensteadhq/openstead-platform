import { Link } from '@tanstack/react-router'
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Skeleton } from 'ui'

import { useOrgSubscriptionQuery } from '@/data/subscriptions/org-subscription-query'
import { FGA_PERMISSIONS, useAsyncCheckPermissionsV2 } from '@/hooks/misc/useCheckPermissionsV2'

export function DeploySubscription({
  orgSlug,
  applicationLimit,
}: {
  orgSlug?: string
  applicationLimit?: number
}) {
  const { can: canReadBilling } = useAsyncCheckPermissionsV2(
    FGA_PERMISSIONS.ORGANIZATION.BILLING_READ
  )
  const subscription = useOrgSubscriptionQuery(
    { orgSlug },
    { enabled: Boolean(orgSlug) && canReadBilling }
  )
  return (
    <div className="space-y-5">
      <Card>
        <CardHeader>
          <CardTitle>Organization subscription</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {orgSlug && canReadBilling && subscription.isPending ? (
            <Skeleton className="h-6 w-32" />
          ) : (
            <div className="flex items-center gap-3">
              <span className="text-lg font-medium">
                {subscription.data?.plan?.name ??
                  (orgSlug ? 'Plan unavailable' : 'Organization plan')}
              </span>
              <Badge variant="secondary">Deploy preview</Badge>
            </div>
          )}
          <p className="text-sm text-foreground-light">
            Manage your subscription, payment methods and invoices through Openstead organization
            billing. Deploy hosting allowances will be defined as part of the organization plan
            before general availability.
          </p>
          {orgSlug && canReadBilling && (
            <Button asChild variant="default">
              <Link to="/org/$slug/billing" params={{ slug: orgSlug }}>
                Manage subscription
              </Link>
            </Button>
          )}
          {!orgSlug && (
            <p className="text-xs text-foreground-muted">
              Sign in to your organization to view its subscription.
            </p>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Application hosting</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <div className="flex justify-between gap-3">
            <span>Included applications</span>
            <span className="text-foreground-light">{applicationLimit ?? 'To be announced'}</span>
          </div>
          <div className="flex justify-between gap-3">
            <span>Preview environments</span>
            <span className="text-foreground-light">To be announced</span>
          </div>
          <div className="flex justify-between gap-3">
            <span>Deployment availability</span>
            <Badge variant="warning">Preview</Badge>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
