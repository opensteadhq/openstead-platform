import { cn, Tooltip, TooltipContent, TooltipTrigger } from 'ui'

import { DynamicLink } from '@/components/ui/DynamicLink'
import { useOrganizationsQuery } from '@/data/organizations/organizations-query'
import { useLastVisitedOrganization } from '@/hooks/misc/useLastVisitedOrganization'
import { useSelectedOrganizationQuery } from '@/hooks/misc/useSelectedOrganization'
import { BASE_PATH, IS_PLATFORM } from '@/lib/constants'
import { useTrack } from '@/lib/telemetry/track'

export const HomeIcon = ({ className }: { className?: string }) => {
  const { data: selectedOrganization } = useSelectedOrganizationQuery()
  const { data: organizations } = useOrganizationsQuery()
  const track = useTrack()

  const { lastVisitedOrganization } = useLastVisitedOrganization()

  const getDefaultOrgRedirect = () => {
    if (lastVisitedOrganization) return `/org/${lastVisitedOrganization}`
    if (selectedOrganization?.slug) return `/org/${selectedOrganization.slug}`
    if (organizations && organizations.length > 0) return `/org/${organizations[0].slug}`
    return '/organizations'
  }

  const href = IS_PLATFORM ? getDefaultOrgRedirect() : '/project/default'

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <DynamicLink
          href={href}
          onClick={() => track('header_home_logo_clicked')}
          className={cn('items-center justify-center shrink-0 flex', className)}
          tabIndex={0}
        >
          <img
            alt="Openstead"
            src={`${BASE_PATH}/img/openstead/openstead-wordmark-white.svg`}
            className="hidden dark:block h-6 w-auto"
          />
          <img
            alt="Openstead"
            src={`${BASE_PATH}/img/openstead/openstead-wordmark-black.svg`}
            className="dark:hidden h-6 w-auto"
          />
          <span className="sr-only">Back to organization home</span>
        </DynamicLink>
      </TooltipTrigger>
      <TooltipContent aria-hidden>Back to organization home</TooltipContent>
    </Tooltip>
  )
}
