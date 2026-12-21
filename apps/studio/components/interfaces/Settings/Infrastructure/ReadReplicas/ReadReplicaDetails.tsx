import { useParams } from 'common'
import { BarChart2Icon } from 'lucide-react'
import { useMemo } from 'react'
import { AWS_REGIONS } from 'shared-data'
import { Card, CardContent, CardHeader, CardTitle } from 'ui'
import { Admonition } from 'ui-patterns/Admonition'
import {
  Chart,
  ChartCard,
  ChartContent,
  ChartEmptyState,
  ChartHeader,
  ChartLine,
  ChartLoadingState,
  ChartMetric,
} from 'ui-patterns/Chart'
import { Input } from 'ui-patterns/DataInputs/Input'
import { FormItemLayout } from 'ui-patterns/form/FormItemLayout/FormItemLayout'
import { PageContainer } from 'ui-patterns/PageContainer'
import { PageSection } from 'ui-patterns/PageSection'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { REPLICA_STATUS } from './ReadReplicas.constants'
import { REPORT_DATERANGE_HELPER_LABELS } from '@/components/interfaces/Reports/Reports.constants'
import { AlertError } from '@/components/ui/AlertError'
import { RegionFlag } from '@/components/ui/RegionFlag'
import { useInfraMonitoringAttributesQuery } from '@/data/analytics/infra-monitoring-query'
import { useLoadBalancersQuery } from '@/data/read-replicas/load-balancers-query'
import { useReplicationLagQuery } from '@/data/read-replicas/replica-lag-query'
import { useReadReplicasQuery } from '@/data/read-replicas/replicas-query'
import { useReadReplicasStatusesQuery } from '@/data/read-replicas/replicas-status-query'
import { useIsFeatureEnabled } from '@/hooks/misc/useIsFeatureEnabled'
import { useReportDateRange } from '@/hooks/misc/useReportDateRange'
import { useSelectedProjectQuery } from '@/hooks/misc/useSelectedProject'
import { getComputeSizeLabel } from '@/lib/compute-labels'
import { getErrorMessage } from '@/lib/get-error-message'

const attribute = 'physical_replication_lag_physical_replication_lag_seconds'

export const ReadReplicaDetails = () => {
  const { ref: projectRef, replicaId } = useParams()

  const {
    data = [],
    isPending: isLoadingDatabases,
    isError: databasesFailed,
    error: databasesError,
  } = useReadReplicasQuery({ projectRef })
  const replica = data.find((x) => x.identifier === replicaId)
  const { identifier, connectionString, status: baseStatus, restUrl, region } = replica ?? {}
  const regionLabel =
    Object.values(AWS_REGIONS).find((x) => x.code === region)?.displayName ??
    (region === 'local' ? 'Openstead development runtime' : region)

  const { data: project } = useSelectedProjectQuery()
  const computeSize = getComputeSizeLabel(project?.infra_compute_size)
  const { projectHomepageShowInstanceSize } = useIsFeatureEnabled([
    'project_homepage:show_instance_size',
  ])

  const { data: statuses = [] } = useReadReplicasStatusesQuery({ projectRef })
  const replicaStatus = statuses.find((x) => x.identifier === identifier)
  const status = replicaStatus?.status ?? baseStatus

  const { data: loadBalancers = [] } = useLoadBalancersQuery({ projectRef })
  const loadBalancer = loadBalancers.find((x) =>
    x.databases.some((x) => x.identifier === identifier)
  )

  const {
    data: lagDuration,
    isPending: isLoadingLag,
    isError: lagFailed,
    error: lagError,
  } = useReplicationLagQuery(
    {
      id: identifier ?? '',
      projectRef,
      connectionString,
    },
    {
      enabled: status === REPLICA_STATUS.ACTIVE_HEALTHY,
      refetchInterval: (query) => (query.state.error ? false : 5000),
    }
  )

  const { selectedDateRange } = useReportDateRange(REPORT_DATERANGE_HELPER_LABELS.LAST_60_MINUTES)
  // [Joshen] This is unused but intentional to scaffold the usage for now, refer to comment below
  const {
    data: infraMonitoringData,
    isPending: isFetchingInfraMonitoring,
    isError: historyFailed,
    error: historyError,
  } = useInfraMonitoringAttributesQuery(
    {
      projectRef,
      attributes: [attribute],
      databaseIdentifier: identifier,
      startDate: selectedDateRange.period_start.date,
      endDate: selectedDateRange.period_end.date,
      interval: selectedDateRange.interval,
    },
    {
      enabled: !!replica && status === 'ACTIVE_HEALTHY',
      refetchInterval: (query) => (query.state.error ? false : 5000),
    }
  )

  const chartData = useMemo(() => {
    if (!infraMonitoringData) return []
    if ('series' in infraMonitoringData)
      return infraMonitoringData.data.flatMap((x) => {
        const value = x.values[attribute]
        return value === undefined
          ? []
          : [{ timestamp: x.period_start, [attribute]: Number(value) }]
      })
    return infraMonitoringData.data.flatMap((x) => {
      const value = x[attribute]
      return value === undefined ? [] : [{ timestamp: x.period_start, [attribute]: Number(value) }]
    })
  }, [infraMonitoringData])
  if (databasesFailed)
    return <AlertError error={databasesError} subject="Failed to retrieve replica" />
  if (isLoadingDatabases) return <GenericSkeletonLoader />
  if (!replica)
    return (
      <Admonition
        type="default"
        title="Read replica not found"
        description="This replica was removed or does not belong to this project. Return to Infrastructure to view the current replicas."
      />
    )

  return (
    <>
      {replica.error && (
        <Admonition
          type="destructive"
          title="Read replica unavailable"
          description={replica.error}
        />
      )}
      {lagFailed && <AlertError error={lagError} subject="Failed to retrieve replication lag" />}
      {historyFailed && (
        <AlertError
          error={{
            message: getErrorMessage(historyError) ?? 'Replication history is unavailable.',
          }}
          subject="Failed to retrieve replication history"
        />
      )}
      <Chart
        className="mt-6"
        isLoading={status === 'ACTIVE_HEALTHY' && (isLoadingLag || isFetchingInfraMonitoring)}
      >
        <ChartCard className="rounded-none border-x-0">
          <ChartHeader className="px-10">
            <ChartMetric
              label="Replication lag"
              value={lagDuration !== undefined && lagDuration !== null ? `${lagDuration}s` : '-'}
            />
          </ChartHeader>
          <ChartContent
            isEmpty={chartData.length === 0}
            emptyState={
              <ChartEmptyState
                icon={<BarChart2Icon size={16} />}
                title="No data to show"
                description={
                  process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true'
                    ? 'Samples appear while the primary and replica are streaming. Unavailable measurements are not shown as zero.'
                    : 'It may take up to 24 hours for data to refresh'
                }
              />
            }
            loadingState={<ChartLoadingState className="h-[228px]" />}
          >
            <div className="h-56 px-5">
              <ChartLine
                showGrid
                showYAxis
                isFullHeight
                data={chartData}
                dataKey={attribute}
                YAxisProps={{
                  tickFormatter: (value) => `${value}s`,
                  width: 80,
                }}
                config={{
                  [attribute]: { label: 'Replication lag' },
                }}
              />
            </div>
          </ChartContent>
        </ChartCard>
      </Chart>
      <PageContainer>
        <PageSection>
          <Card>
            <CardHeader>
              <CardTitle>Replica Information</CardTitle>
            </CardHeader>
            {isLoadingDatabases ? (
              <CardContent>
                <GenericSkeletonLoader />
              </CardContent>
            ) : (
              <>
                {loadBalancer && (
                  <CardContent>
                    <FormItemLayout
                      isReactForm={false}
                      layout="horizontal"
                      label="Load Balancer URL"
                      description="RESTful endpoint for querying and managing your databases through your load balancer."
                    >
                      <Input readOnly copy className="input-mono" value={loadBalancer?.endpoint} />
                    </FormItemLayout>
                  </CardContent>
                )}
                <CardContent className="flex flex-col gap-y-4">
                  <FormItemLayout isReactForm={false} layout="horizontal" label="Replica URL">
                    <Input readOnly copy className="input-mono" value={restUrl} />
                  </FormItemLayout>
                  <FormItemLayout isReactForm={false} layout="horizontal" label="Region">
                    <Input
                      readOnly
                      className="input-mono"
                      value={regionLabel}
                      icon={<RegionFlag className="w-5" region={region ?? ''} />}
                    />
                  </FormItemLayout>
                  {projectHomepageShowInstanceSize && (
                    <FormItemLayout
                      isReactForm={false}
                      layout="horizontal"
                      label="Compute Size"
                      description="Size of replica will be identical to the primary database."
                    >
                      <Input readOnly className="input-mono" value={computeSize} />
                    </FormItemLayout>
                  )}
                </CardContent>
              </>
            )}
          </Card>
        </PageSection>
      </PageContainer>
    </>
  )
}
