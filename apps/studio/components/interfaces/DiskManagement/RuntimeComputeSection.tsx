import { useQueryClient } from '@tanstack/react-query'
import { useParams } from 'common'
import { useEffect, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { Button, Form } from 'ui'
import { Admonition } from 'ui-patterns/Admonition'
import { PageSection, PageSectionContent } from 'ui-patterns/PageSection'
import { z } from 'zod'

import type { DiskStorageSchemaType } from './DiskManagement.schema'
import { ComputeSection } from './DiskManagementForm.sections'
import { DiskManagementReviewAndSubmitDialog } from './DiskManagementReviewAndSubmitDialog/DiskManagementReviewAndSubmitDialog'
import { AlertError } from '@/components/ui/AlertError'
import { analyticsKeys } from '@/data/analytics/keys'
import { projectKeys } from '@/data/projects/keys'
import { useProjectStatusQuery } from '@/data/projects/project-status-query'
import { replicaKeys } from '@/data/read-replicas/keys'
import { subscriptionKeys } from '@/data/subscriptions/keys'
import { useProjectAddonUpdateMutation } from '@/data/subscriptions/project-addon-update-mutation'
import { useProjectAddonsQuery } from '@/data/subscriptions/project-addons-query'
import { FGA_PERMISSIONS, useAsyncCheckPermissionsV2 } from '@/hooks/misc/useCheckPermissionsV2'
import { getErrorMessage } from '@/lib/get-error-message'

export function RuntimeComputeSection() {
  const { ref } = useParams()
  const client = useQueryClient()
  const { data: addons } = useProjectAddonsQuery({ projectRef: ref })
  const billing = addons?.billing
  const settingsRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false),
    [operationId, setOperationId] = useState<string | null>(null),
    [error, setError] = useState<string | null>(null)
  const {
    data: state,
    isError,
    error: statusError,
  } = useProjectStatusQuery({ projectRef: ref }, { refetchInterval: 2000 })
  const { can } = useAsyncCheckPermissionsV2(FGA_PERMISSIONS.PROJECT.INFRA_DISK_CONFIG_WRITE)
  const form = useForm<DiskStorageSchemaType>({
    values: {
      computeSize: state?.compute_size === 'micro' ? 'ci_micro' : 'ci_nano',
      storageType: 'gp3',
      totalSize: 0,
      provisionedIOPS: 0,
      throughput: 0,
    },
  })
  const { isDirty } = form.formState
  const mutation = useProjectAddonUpdateMutation()
  const job = state?.compute_operation
  const resizing =
    mutation.isPending || state?.status === 'RESIZING' || !!(operationId && job?.id !== operationId)
  useEffect(() => {
    if (!operationId || job?.id !== operationId || job.status === 'pending') return
    void client.invalidateQueries({ queryKey: projectKeys.detail(ref) })
    void client.invalidateQueries({ queryKey: subscriptionKeys.addons(ref) })
    void client.invalidateQueries({ queryKey: replicaKeys.list(ref) })
    void client.invalidateQueries({ queryKey: analyticsKeys.infraMonitoringRoot(ref) })
    setOperationId(null)
  }, [operationId, job, client, ref])
  async function submit(values: DiskStorageSchemaType) {
    setError(null)
    try {
      const variant = z.enum(['ci_nano', 'ci_micro']).parse(values.computeSize)
      const selected = addons?.available_addons
        .find((a) => a.type === 'compute_instance')
        ?.variants.find((v) => v.identifier === variant)
      if (!selected) throw new Error('Refresh the compute options and review the price.')
      const result = await mutation.mutateAsync({
        monthlyCents: Math.round(selected.price * 100),
        projectRef: ref,
        type: 'compute_instance',
        variant,
      })
      const accepted = z.object({ operation_id: z.string().nullable() }).parse(result)
      setOperationId(accepted.operation_id)
      setOpen(false)
      await client.invalidateQueries({ queryKey: projectKeys.status(ref) })
    } catch (e) {
      setError(getErrorMessage(e))
    }
  }
  if (isError)
    return <AlertError error={statusError} subject="Failed to retrieve compute operation" />
  return (
    <Form {...form}>
      <form onSubmit={(e) => e.preventDefault()}>
        <ComputeSection
          form={form}
          settingsRef={settingsRef}
          showBillingBadge={false}
          beforePrice={0}
          afterPrice={0}
          disabled={!can || resizing || state?.status !== 'ACTIVE_HEALTHY'}
        />
        <PageSection>
          <PageSectionContent>
            <Admonition
              type="default"
              title="Project compute allocation"
              description="Paid compute is prorated for active time and invoiced separately from usage caps. Changing size restarts your database."
            />
            {billing && (
              <p className="text-sm text-foreground-light">
                Your organization includes {billing.database_gb} GB of database usage.
                {billing.database_overage
                  ? ' Additional usage costs ' + billing.database_overage + '.'
                  : ' Usage is capped at the plan allowance.'}
              </p>
            )}
            {resizing && (
              <Admonition
                type="default"
                title={
                  job?.status === 'pending' || operationId
                    ? 'Resizing compute'
                    : 'Project operation in progress'
                }
                description={
                  job?.status === 'pending' || operationId
                    ? 'The database is restarting. Your data volume is retained. Wait for the operation to finish.'
                    : 'Wait for the current project operation to finish before changing compute size.'
                }
              />
            )}
            {job?.status === 'failed' && (
              <Admonition
                type="destructive"
                title="Compute resize failed"
                description={
                  job.error ?? 'Retry the operation after checking runtime availability.'
                }
              />
            )}
            {job?.status === 'succeeded' && !resizing && (
              <Admonition
                type="default"
                title="Compute resize complete"
                description="The requested resource limits were applied and runtime readiness was verified."
              />
            )}
            {isDirty && (
              <div className="flex justify-end gap-3">
                <Button disabled={resizing} onClick={() => form.reset()}>
                  Cancel
                </Button>
                <DiskManagementReviewAndSubmitDialog
                  loading={mutation.isPending}
                  disabledReason={
                    resizing ? 'Wait for the current compute operation to finish.' : undefined
                  }
                  disabled={!can || resizing || state?.status !== 'ACTIVE_HEALTHY'}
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
