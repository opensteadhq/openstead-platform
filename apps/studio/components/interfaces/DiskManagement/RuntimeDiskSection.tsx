import { useQueryClient } from '@tanstack/react-query'
import { useParams } from 'common'
import { useEffect, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { Button, Form } from 'ui'
import { Admonition } from 'ui-patterns/Admonition'
import { PageSection, PageSectionContent } from 'ui-patterns/PageSection'
import { z } from 'zod'

import type { DiskStorageSchemaType } from './DiskManagement.schema'
import { DiskSection } from './DiskManagementForm.sections'
import { DiskManagementReviewAndSubmitDialog } from './DiskManagementReviewAndSubmitDialog/DiskManagementReviewAndSubmitDialog'
import { AlertError } from '@/components/ui/AlertError'
import { analyticsKeys } from '@/data/analytics/keys'
import { useDiskAttributesQuery } from '@/data/config/disk-attributes-query'
import { useUpdateDiskAttributesMutation } from '@/data/config/disk-attributes-update-mutation'
import { useDiskUtilizationQuery } from '@/data/config/disk-utilization-query'
import { configKeys } from '@/data/config/keys'
import { projectKeys } from '@/data/projects/keys'
import { useProjectStatusQuery } from '@/data/projects/project-status-query'
import { FGA_PERMISSIONS, useAsyncCheckPermissionsV2 } from '@/hooks/misc/useCheckPermissionsV2'
import { getErrorMessage } from '@/lib/get-error-message'

export function RuntimeDiskSection() {
  const { ref } = useParams()
  const client = useQueryClient()
  const settingsRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false),
    [error, setError] = useState<string | null>(null)
  const [operationId, setOperationId] = useState<string | null>(null)
  const {
    data,
    isPending,
    isError,
    error: queryError,
  } = useDiskAttributesQuery(
    { projectRef: ref },
    { refetchInterval: (query) => (query.state.error ? false : 2000) }
  )
  const { data: status } = useProjectStatusQuery({ projectRef: ref }, { refetchInterval: 2000 })
  const { data: util } = useDiskUtilizationQuery(
    { projectRef: ref },
    { enabled: status?.status === 'ACTIVE_HEALTHY' }
  )
  const { can } = useAsyncCheckPermissionsV2(FGA_PERMISSIONS.PROJECT.INFRA_DISK_CONFIG_WRITE)
  const mutation = useUpdateDiskAttributesMutation({ onError: (e) => setError(e.message) })
  const form = useForm<DiskStorageSchemaType>({
    values: {
      computeSize: status?.compute_size === 'micro' ? 'ci_micro' : 'ci_nano',
      storageType: 'gp3',
      totalSize: data?.attributes.size_gb ?? 1,
      provisionedIOPS: 0,
      throughput: 0,
    },
  })
  const { isDirty } = form.formState
  const job = data?.runtime?.operation
  const busy =
    mutation.isPending ||
    status?.status === 'RESIZING' ||
    job?.status === 'pending' ||
    !!(operationId && job?.id !== operationId)
  useEffect(() => {
    if (!operationId || job?.id !== operationId || job.status === 'pending') return
    void client.invalidateQueries({ queryKey: configKeys.diskUtilization(ref) })
    void client.invalidateQueries({ queryKey: projectKeys.detail(ref) })
    void client.invalidateQueries({ queryKey: projectKeys.status(ref) })
    void client.invalidateQueries({ queryKey: analyticsKeys.infraMonitoringRoot(ref) })
    setOperationId(null)
  }, [operationId, job, client, ref])
  async function submit(values: DiskStorageSchemaType) {
    setError(null)
    try {
      const result = await mutation.mutateAsync({
        ref,
        storageType: 'gp3',
        provisionedIOPS: 0,
        throughput: 0,
        totalSize: values.totalSize,
      })
      const accepted = z.object({ operation_id: z.string().nullable() }).parse(result)
      setOperationId(accepted.operation_id)
      setOpen(false)
      await client.invalidateQueries({ queryKey: projectKeys.status(ref) })
    } catch (e) {
      setError(getErrorMessage(e))
    }
  }
  if (isPending) return <Admonition type="default" title="Loading disk configuration" />
  if (isError)
    return <AlertError error={queryError} subject="Failed to retrieve disk configuration" />
  if (!data?.runtime) return null
  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(submit)}>
        <DiskSection
          form={form}
          settingsRef={settingsRef}
          showBillingBadge={false}
          beforePrice={0}
          afterPrice={0}
          isNoticeVisible={false}
          isReadOnlyMode={false}
          usedPercentage={0}
          isWithinCooldownWindow={false}
          currentDiskSizeGb={data.attributes.size_gb}
          disableDiskSizeInput={!can || busy || status?.status !== 'ACTIVE_HEALTHY'}
          runtimeLimits={{
            min: data.attributes.size_gb,
            max: data.runtime.capabilities.max_size_gb,
          }}
        />
        <PageSection>
          <PageSectionContent>
            {util && (
              <Admonition
                type="default"
                title="Filesystem usage"
                description={`${(util.metrics.fs_used_bytes / 1024 ** 3).toFixed(2)} GB used. Provisioned disk: ${data.attributes.size_gb} GB.`}
              />
            )}
            {busy && (
              <Admonition
                type="default"
                title={
                  job?.status === 'pending' || operationId
                    ? 'Growing disk'
                    : 'Project operation in progress'
                }
                description={
                  job?.status === 'pending' || operationId
                    ? 'Openstead is extending the disk and verifying its filesystem. Your existing data is retained.'
                    : 'Wait for the current project operation to finish before changing disk size.'
                }
              />
            )}
            {job?.status === 'failed' && (
              <Admonition
                type="destructive"
                title="Disk resize failed"
                description={`${job.error ?? 'Retry after checking runtime availability.'} Requested size: ${job.target_size} GB.`}
              />
            )}
            {job?.status === 'succeeded' && !busy && (
              <Admonition
                type="default"
                title="Disk resize complete"
                description="The backing disk and mounted filesystem were expanded and verified."
              />
            )}
            {isDirty && (
              <div className="flex justify-end gap-3">
                <Button disabled={busy} onClick={() => form.reset()}>
                  Cancel
                </Button>
                <DiskManagementReviewAndSubmitDialog
                  runtimeDisk
                  loading={mutation.isPending}
                  disabled={!can || busy || status?.status !== 'ACTIVE_HEALTHY'}
                  disabledReason="Wait for the current project operation to finish."
                  form={form}
                  numReplicas={0}
                  isDialogOpen={open}
                  setIsDialogOpen={setOpen}
                  onSubmit={submit}
                  message={error ? { type: 'error', message: error } : null}
                />
              </div>
            )}
          </PageSectionContent>
        </PageSection>
      </form>
    </Form>
  )
}
