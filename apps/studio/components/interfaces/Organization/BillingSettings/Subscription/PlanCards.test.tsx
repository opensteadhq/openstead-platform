import { screen } from '@testing-library/react'
import { HttpResponse } from 'msw'
import { describe, expect, it, vi } from 'vitest'

import { PlanCards } from './PlanCards'
import { customRender } from '@/tests/lib/custom-render'
import { addAPIMock, type APIErrorBody } from '@/tests/lib/msw'

describe('PlanCards', () => {
  it('does not offer zero-priced upgrades when the plan catalogue is unavailable', () => {
    addAPIMock({
      method: 'get',
      path: '/platform/projects/:ref',
      response: () =>
        HttpResponse.json<APIErrorBody>({ message: 'No project selected' }, { status: 404 }),
    })
    customRender(
      <PlanCards
        availablePlans={[]}
        isLoadingPlans={false}
        currentSubscriptionPlanId="free"
        currentSubscriptionPlanName="Free"
        canUpdateSubscription={true}
        isPartnerBilledOrganization={false}
        hasOrioleProjects={false}
        selectedOrganization={undefined}
        onSelectTier={vi.fn()}
      />
    )

    expect(screen.getByText('Plan changes are unavailable')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Upgrade to Pro' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Upgrade to Team' })).not.toBeInTheDocument()
  })
})
