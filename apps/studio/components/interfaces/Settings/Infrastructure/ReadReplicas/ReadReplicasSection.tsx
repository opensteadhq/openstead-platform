import { Database } from 'icons'
import { PlusIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button, Card, CardContent, Table, TableBody, TableHead, TableHeader, TableRow } from 'ui'
import { EmptyStatePresentational } from 'ui-patterns/EmptyStatePresentational'
import {
  PageSection,
  PageSectionAside,
  PageSectionContent,
  PageSectionDescription,
  PageSectionMeta,
  PageSectionSummary,
  PageSectionTitle,
} from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { AddReadReplicaDialog } from './AddReadReplicaDialog'
import { ReadReplicaRow } from './ReadReplicaRow'
import { REPLICA_STATUS } from './ReadReplicas.constants'
import type { RecommendedComputeForReadReplicas } from './recommendCompute'
import { AlertError } from '@/components/ui/AlertError'
import { DocsButton } from '@/components/ui/DocsButton'
import { HighAvailabilityDisabledSectionNotice } from '@/components/ui/HighAvailability/HighAvailabilityDisabledSectionNotice'
import { useReplicaCapabilitiesQuery } from '@/data/read-replicas/replica-capabilities-query'
import { useReadReplicasQuery } from '@/data/read-replicas/replicas-query'
import { createQueryHooks } from '@/hooks/misc/createQueryHooks'
import { useProjectRef } from '@/hooks/misc/routeParams'
import { useIsFeatureEnabled } from '@/hooks/misc/useIsFeatureEnabled'
import { useIsHighAvailability } from '@/hooks/misc/useSelectedProject'
import { DOCS_URL } from '@/lib/constants'

interface ReadReplicasSectionProps {
  onRecommendCompute: (size: RecommendedComputeForReadReplicas) => void
}

const { useQueryState } = createQueryHooks('/project/$ref/settings/infrastructure/')

export const ReadReplicasSection = ({ onRecommendCompute }: ReadReplicasSectionProps) => {
  const projectRef = useProjectRef()
  const canCreateReplicas = true
  const isHighAvailability = useIsHighAvailability()

  const { infrastructureReadReplicas } = useIsFeatureEnabled(['infrastructure:read_replicas'])
  const [addReplica, setAddReplicaOpen] = useQueryState('addReplica', { history: 'push' })
  const isAddReplicaOpen = addReplica === true
  const setAddReplica = (open: boolean) => {
    void setAddReplicaOpen(open ? true : undefined)
  }

  const [statusRefetchInterval, setStatusRefetchInterval] = useState<number | false>(5000)

  const {
    data: databases = [],
    error: databasesError,
    isPending: isDatabasesLoading,
    isError: isDatabasesError,
    isSuccess: isDatabasesSuccess,
  } = useReadReplicasQuery(
    { projectRef },
    {
      enabled: infrastructureReadReplicas && !isHighAvailability,
      refetchInterval: (query) =>
        query.state.error
          ? false
          : process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true'
            ? 5000
            : infrastructureReadReplicas
              ? statusRefetchInterval
              : false,
    }
  )

  const hosted = process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true'
  const { data: capabilities } = useReplicaCapabilitiesQuery({ projectRef })
  const readReplicas = databases.filter((database) => database.identifier !== projectRef)
  const hasReplicas = isDatabasesSuccess && readReplicas.length > 0
  const canAddReplica =
    canCreateReplicas &&
    (!hosted ||
      (capabilities?.enabled === true &&
        isDatabasesSuccess &&
        readReplicas.length < capabilities.max_replicas))

  useEffect(() => {
    if (!isDatabasesSuccess) return

    const fixedStatuses = [
      REPLICA_STATUS.ACTIVE_HEALTHY,
      REPLICA_STATUS.ACTIVE_UNHEALTHY,
      REPLICA_STATUS.INIT_READ_REPLICA_FAILED,
    ]
    const replicasInTransition = databases.filter(
      (database) => database.identifier !== projectRef && !fixedStatuses.includes(database.status)
    )
    if (replicasInTransition.length === 0) setStatusRefetchInterval(false)
  }, [isDatabasesSuccess, databases, projectRef])

  if (!infrastructureReadReplicas) return null

  return (
    <>
      <PageSection id="read-replicas">
        <PageSectionMeta>
          <PageSectionSummary>
            <PageSectionTitle>Read replicas</PageSectionTitle>
            <PageSectionDescription>
              Scale reads or serve queries closer to users.
            </PageSectionDescription>
          </PageSectionSummary>

          <PageSectionAside>
            <DocsButton href={`${DOCS_URL}/guides/platform/read-replicas`} />
            {!isHighAvailability && canAddReplica && (
              <Button
                type="button"
                variant="primary"
                icon={<PlusIcon />}
                onClick={() => setAddReplica(true)}
              >
                Add read replica
              </Button>
            )}
          </PageSectionAside>
        </PageSectionMeta>

        <HighAvailabilityDisabledSectionNotice title="Read replicas are unavailable on High Availability projects" />

        <PageSectionContent className="flex flex-col gap-y-4">
          {isDatabasesError && (
            <AlertError error={databasesError} subject="Failed to retrieve read replicas" />
          )}

          {!isHighAvailability && isDatabasesLoading && <GenericSkeletonLoader />}

          {isDatabasesSuccess && hasReplicas && (
            <Card>
              <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-[20px]" />
                      <TableHead className="w-[250px]">Name</TableHead>
                      <TableHead className="w-[150px]">Status</TableHead>
                      <TableHead className="w-[150px]">Lag</TableHead>
                      <TableHead />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {readReplicas.map((replica) => (
                      <ReadReplicaRow
                        key={replica.identifier}
                        replica={replica}
                        onUpdateReplica={() => setStatusRefetchInterval(5000)}
                      />
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}

          {!isHighAvailability && isDatabasesSuccess && !hasReplicas && (
            <EmptyStatePresentational
              icon={Database}
              title="No read replicas"
              description={
                hosted && capabilities?.enabled === false
                  ? 'This runtime does not support provisioning read replicas for this project.'
                  : 'All reads and writes currently go to the primary.'
              }
            >
              {!isHighAvailability && canAddReplica && (
                <Button type="button" icon={<PlusIcon />} onClick={() => setAddReplica(true)}>
                  Add read replica
                </Button>
              )}
            </EmptyStatePresentational>
          )}
        </PageSectionContent>
      </PageSection>

      {canAddReplica && (
        <AddReadReplicaDialog
          open={isAddReplicaOpen}
          onOpenChange={setAddReplica}
          onSuccess={() => setStatusRefetchInterval(5000)}
          onRecommendCompute={onRecommendCompute}
        />
      )}
    </>
  )
}
