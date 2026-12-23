import { useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { AlertCircleIcon, DatabaseBackupIcon } from 'lucide-react'
import { useEffect } from 'react'
import { Button } from 'ui'
import { Alert, AlertDescription, AlertTitle } from 'ui'
import { Admonition } from 'ui-patterns/Admonition'
import { PageContainer } from 'ui-patterns/PageContainer'
import {
  PageHeader,
  PageHeaderMeta,
  PageHeaderNavigationTabs,
  PageHeaderSummary,
  PageHeaderTitle,
} from 'ui-patterns/PageHeader'
import { PageSection, PageSectionContent } from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'
import { z } from 'zod'

import DatabaseBackupsNav from '@/components/interfaces/Database/Backups/DatabaseBackupsNav'
import { PITRNotice } from '@/components/interfaces/Database/Backups/PITR/PITRNotice'
import { PITRSelection } from '@/components/interfaces/Database/Backups/PITR/PITRSelection'
import PITRSidePanel from '@/components/interfaces/Settings/Addons/PITRSidePanel'
import { AlertError } from '@/components/ui/AlertError'
import { DocsButton } from '@/components/ui/DocsButton'
import { HighAvailabilityDisabledEmptyState } from '@/components/ui/HighAvailability/HighAvailabilityDisabledEmptyState'
import { NoPermission } from '@/components/ui/NoPermission'
import { UpgradeToPro } from '@/components/ui/UpgradeToPro'
import { useBackupsQuery } from '@/data/database/backups-query'
import { databaseKeys } from '@/data/database/keys'
import { usePitrQuery } from '@/data/database/pitr-config'
import { projectKeys } from '@/data/projects/keys'
import { useCheckEntitlements } from '@/hooks/misc/useCheckEntitlements'
import { FGA_PERMISSIONS, useAsyncCheckPermissionsV2 } from '@/hooks/misc/useCheckPermissionsV2'
import { useHighAvailability } from '@/hooks/misc/useHighAvailability'
import {
  useIsOrioleDbInAws,
  useOrioleDbReleaseStage,
  useSelectedProjectQuery,
} from '@/hooks/misc/useSelectedProject'
import { DOCS_URL, PROJECT_STATUS } from '@/lib/constants'
import { useAddonsPagePanel } from '@/state/addons-page'

export const Route = createFileRoute('/project/$ref/database/backups/pitr')({
  component: DatabasePhysicalBackups,
  validateSearch: z.object({ panel: z.literal('pitr').optional() }),
  staticData: {
    databaseLayoutTitle: 'Backups',
  },
})

function DatabasePhysicalBackups() {
  return (
    <>
      <PageHeader>
        <PageHeaderMeta>
          <PageHeaderSummary>
            <PageHeaderTitle>Database Backups</PageHeaderTitle>
          </PageHeaderSummary>
        </PageHeaderMeta>
        <PageHeaderNavigationTabs>
          <DatabaseBackupsNav active="pitr" />
        </PageHeaderNavigationTabs>
      </PageHeader>
      <PageContainer>
        <PageSection>
          <PageSectionContent>
            <div className="space-y-8">
              <PITR />
            </div>
          </PageSectionContent>
        </PageSection>
      </PageContainer>
    </>
  )
}

const PITR = () => {
  const { ref: projectRef } = Route.useParams()
  const isOpenstead = process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true'
  const recovery = usePitrQuery({ projectRef })
  const { setPanel } = useAddonsPagePanel()
  const client = useQueryClient()
  const recoveryState = recovery.data?.state
  useEffect(() => {
    if (isOpenstead && (recoveryState === 'ready' || recoveryState === 'disabled')) {
      void client.invalidateQueries({ queryKey: projectKeys.detail(projectRef) })
      void client.invalidateQueries({ queryKey: databaseKeys.backups(projectRef) })
    }
  }, [client, isOpenstead, projectRef, recoveryState])
  const { data: project, isPending: isProjectPending } = useSelectedProjectQuery()
  const { isHighAvailability } = useHighAvailability()
  const { hasAccess: hasAccessToPitr, isLoading: isLoadingEntitlements } =
    useCheckEntitlements('pitr.available_variants')
  const isOrioleDbInAws = useIsOrioleDbInAws()
  const orioleDbReleaseStage = useOrioleDbReleaseStage()
  const {
    data: backups,
    error,
    isPending: isLoadingBackups,
    isError,
    isSuccess,
  } = useBackupsQuery({ projectRef })

  const isLoading = isLoadingBackups || isLoadingEntitlements || isProjectPending
  const isEnabled = backups?.pitr_enabled
  const isActiveHealthy = project?.status === PROJECT_STATUS.ACTIVE_HEALTHY

  const { can: canReadPhysicalBackups, isSuccess: isPermissionsLoaded } =
    useAsyncCheckPermissionsV2(FGA_PERMISSIONS.PROJECT.BACKUPS_READ)

  if (isPermissionsLoaded && !canReadPhysicalBackups) {
    return <NoPermission resourceText="view PITR backups" />
  }

  if (isOrioleDbInAws) {
    return (
      <Admonition
        type="default"
        title="Point-in-Time Recovery is not available for OrioleDB"
        description={`OrioleDB is currently in public ${orioleDbReleaseStage} and Point-in-Time Recovery is unavailable on OrioleDB projects`}
      >
        <DocsButton abbrev={false} className="mt-2" href={DOCS_URL} />
      </Admonition>
    )
  }

  if (isError) return <AlertError error={error} subject="Failed to retrieve PITR backups" />
  if (isOpenstead && recovery.isError)
    return <AlertError error={recovery.error} subject="Failed to retrieve recovery configuration" />
  if (isLoading || (isOpenstead && recovery.isPending)) {
    return <GenericSkeletonLoader />
  }

  if (isHighAvailability) {
    return (
      <HighAvailabilityDisabledEmptyState
        icon={DatabaseBackupIcon}
        title="Point-in-Time Recovery unavailable on High Availability projects"
        description="We're working to bring point-in-time recovery to High Availability projects. Contact support if this is blocking your work."
        className="max-w-none mx-0"
      />
    )
  }

  return (
    <>
      {isOpenstead && (
        <>
          <PITRSidePanel />
          {recovery.data?.error && (
            <Admonition
              type="warning"
              title="Continuous backup needs attention"
              description={recovery.data.error}
            />
          )}
          {['enabling', 'disabling'].includes(recovery.data?.state ?? '') && (
            <Admonition
              type="note"
              title="Updating point-in-time recovery"
              description="Wait for the database restart and physical backup to complete. The recovery window appears after WAL is archived."
            />
          )}
        </>
      )}
      {isSuccess && (
        <>
          {!isEnabled && isOpenstead && (
            <Admonition
              type="default"
              title="Point-in-time recovery"
              description="Archive database changes and restore to a selected second within the available recovery window. Development runtime: $0/month. No payment is collected."
            >
              <Button
                disabled={['enabling', 'disabling'].includes(recovery.data?.state ?? '')}
                onClick={() => setPanel('pitr')}
              >
                Configure point-in-time recovery
              </Button>
            </Admonition>
          )}
          {!isEnabled && !isOpenstead && (
            <UpgradeToPro
              addon={hasAccessToPitr ? 'pitr' : undefined}
              source="pitr"
              featureProposition="enable Point-in-Time Recovery"
              primaryText={
                hasAccessToPitr
                  ? 'Point in Time Recovery is available as an add-on'
                  : 'Point in Time Recovery is a Pro Plan add-on'
              }
              secondaryText={
                !hasAccessToPitr
                  ? 'Roll back your database to a specific second. Starts at $100/month. Pro Plan already includes daily backups at no extra cost.'
                  : 'Enable the add-on to add point-in-time recovery to your project.'
              }
            />
          )}
          {isEnabled && !isActiveHealthy && (
            <Alert>
              <AlertCircleIcon />
              <AlertTitle>
                Point in Time Recovery is not available while project is offline
              </AlertTitle>
              <AlertDescription>
                Your project needs to be online to restore your database with Point in Time Recovery
              </AlertDescription>
            </Alert>
          )}
          {isEnabled && isActiveHealthy && (
            <>
              <PITRNotice />
              <PITRSelection />
            </>
          )}
        </>
      )}
    </>
  )
}
