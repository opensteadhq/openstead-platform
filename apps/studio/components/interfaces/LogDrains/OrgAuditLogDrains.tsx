import { useParams } from 'common'
import { ChevronDownIcon } from 'lucide-react'
import { cloneElement, useState } from 'react'
import { toast } from 'sonner'
import {
  Alert,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from 'ui'
import ConfirmationModal from 'ui-patterns/Dialogs/ConfirmationModal'
import { GenericSkeletonLoader } from 'ui-patterns/ShimmeringLoader'

import { LogDrainDestinationSheetForm } from './LogDrainDestinationSheetForm'
import { LogDrainType } from './LogDrains.constants'
import { LogDrainsList } from './LogDrainsList'
import { useEnabledLogDrainTypes } from './useEnabledLogDrainTypes'
import { AlertError } from '@/components/ui/AlertError'
import { Shortcut } from '@/components/ui/Shortcut'
import { UpgradePlanButton } from '@/components/ui/UpgradePlanButton'
import { useAuditLogDrainsQuery } from '@/data/log-drains/audit-log-drains-query'
import {
  AuditLogDrainConfig,
  AuditLogDrainCreateVariables,
  useCreateAuditLogDrainMutation,
} from '@/data/log-drains/create-audit-log-drain-mutation'
import { useDeleteAuditLogDrainMutation } from '@/data/log-drains/delete-audit-log-drain-mutation'
import { LogDrainData } from '@/data/log-drains/log-drains-query'
import { useTestAuditLogDrainMutation } from '@/data/log-drains/test-audit-log-drain-mutation'
import { useUpdateAuditLogDrainMutation } from '@/data/log-drains/update-audit-log-drain-mutation'
import { useCheckEntitlements } from '@/hooks/misc/useCheckEntitlements'
import { FGA_PERMISSIONS, useAsyncCheckPermissionsV2 } from '@/hooks/misc/useCheckPermissionsV2'
import { useTrack } from '@/lib/telemetry/track'
import { SHORTCUT_IDS } from '@/state/shortcuts/registry'

export function OrgAuditLogDrains() {
  const { slug } = useParams() as { slug: string }
  const track = useTrack()

  const { can: canManageLogDrains, isLoading: isLoadingPermissions } = useAsyncCheckPermissionsV2(
    FGA_PERMISSIONS.ORGANIZATION.CONFIG_WRITE
  )

  const {
    hasAccess: hasAccessToLogDrains,
    isLoading: isLoadingEntitlement,
    error: entitlementError,
  } = useCheckEntitlements('audit_log_drains', slug)

  const [open, setOpen] = useState(false)
  const [mode, setMode] = useState<'create' | 'update'>('create')
  const [selectedLogDrain, setSelectedLogDrain] = useState<Partial<LogDrainData> | null>(null)
  const [isCreateConfirmModalOpen, setIsCreateConfirmModalOpen] = useState(false)
  const [pendingLogDrainValues, setPendingLogDrainValues] =
    useState<AuditLogDrainCreateVariables | null>(null)

  const enabledDrainTypes = useEnabledLogDrainTypes(['webhook'])

  const {
    data: logDrains,
    isPending: isLoadingDrains,
    error,
    isError,
  } = useAuditLogDrainsQuery(
    { slug },
    {
      enabled:
        !isLoadingPermissions &&
        canManageLogDrains &&
        !isLoadingEntitlement &&
        hasAccessToLogDrains,
    }
  )

  const { mutate: createLogDrain, isPending: createLoading } = useCreateAuditLogDrainMutation({
    onSuccess: () => {
      toast.success('Audit log drain destination created')
      setPendingLogDrainValues(null)
      setIsCreateConfirmModalOpen(false)
      setOpen(false)
    },
  })

  const { mutate: updateLogDrain, isPending: updateLoading } = useUpdateAuditLogDrainMutation({
    onSuccess: () => {
      toast.success('Audit log drain updated')
      setOpen(false)
    },
  })

  const { mutate: deleteLogDrain, isPending: isDeleting } = useDeleteAuditLogDrainMutation()

  const { mutate: testLogDrain, isPending: isTesting } = useTestAuditLogDrainMutation({
    onSuccess: (result) => {
      if (result['connected?']) {
        toast.success('Audit log drain connection test succeeded')
        return
      }
      const reason = result.reason ? `: ${result.reason}` : ''
      toast.error(`Audit log drain connection test failed${reason}`)
    },
  })

  const isLoading = createLoading || updateLoading

  function handleNewClick(src: LogDrainType) {
    setSelectedLogDrain({ type: src })
    setMode('create')
    setOpen(true)
  }

  function handleAddDestinationClick() {
    setSelectedLogDrain(null)
    setMode('create')
    setOpen(true)
  }

  if (isLoadingPermissions || isLoadingEntitlement) {
    return <GenericSkeletonLoader />
  }

  if (entitlementError)
    return <AlertError error={entitlementError} subject="Failed to retrieve audit drain access" />

  if (!hasAccessToLogDrains) {
    return (
      <div className="flex flex-col items-center gap-4 rounded border border-dashed py-12 px-6 text-center">
        <div className="flex flex-col gap-1">
          <p className="text-foreground">Audit log drains are not available on your plan</p>
          <p className="text-sm text-foreground-light">
            Upgrade to a Team or Enterprise Plan to export your organization audit logs to your
            preferred destination.
          </p>
        </div>
        <UpgradePlanButton
          plan="Team"
          source="audit-log-drains-empty-state"
          featureProposition="use Audit Log Drains"
        />
      </div>
    )
  }

  if (!canManageLogDrains) {
    return <Alert variant="default">You do not have permission to manage audit log drains</Alert>
  }

  return (
    <div className="flex flex-col gap-6">
      <Alert variant="default">
        New organization audit events are delivered as JSON arrays. Failed deliveries retry for up
        to 30 days. Receivers should deduplicate by request_id. Public HTTPS destinations are
        required.
      </Alert>
      {!!logDrains?.length && (
        <div className="flex items-center justify-end">
          <div className="flex items-center">
            <Shortcut
              id={SHORTCUT_IDS.LOG_DRAINS_ADD_DESTINATION}
              onTrigger={handleAddDestinationClick}
              options={{ enabled: canManageLogDrains }}
              side="bottom"
              tooltipOpen={open ? false : undefined}
            >
              <Button
                disabled={!canManageLogDrains}
                onClick={handleAddDestinationClick}
                variant="primary"
                className="rounded-r-none px-3 hover:z-10 focus-visible:z-10 focus-visible:rounded-r-sm"
              >
                Add destination
              </Button>
            </Shortcut>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="primary"
                  aria-label="Choose destination type"
                  className="shrink-0 rounded-l-none px-1 py-1.25 -ml-px focus-visible:z-10 focus-visible:rounded-l-sm"
                  icon={<ChevronDownIcon />}
                />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" side="bottom">
                {enabledDrainTypes.map((drainType) => (
                  <DropdownMenuItem
                    key={drainType.value}
                    onClick={() => handleNewClick(drainType.value)}
                  >
                    <div className="flex items-center gap-3">
                      {cloneElement(drainType.icon, { height: 16, width: 16 })}
                      <div className="space-y-1">
                        <p className="block text-foreground">{drainType.name}</p>
                      </div>
                    </div>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      )}

      <LogDrainDestinationSheetForm
        allowedTypes={['webhook']}
        showPricing={false}
        mode={mode}
        open={open}
        onOpenChange={(v) => {
          if (!v) {
            setSelectedLogDrain(null)
          }
          setOpen(v)
        }}
        defaultValues={{
          ...selectedLogDrain,
          type: selectedLogDrain?.type ? selectedLogDrain.type : 'webhook',
        }}
        isLoading={isLoading}
        existingDrainNames={(logDrains ?? []).map((drain) => drain.name)}
        onSaveClick={(type) => {
          track('audit_log_drain_save_button_clicked', { destination: type })
        }}
        onSubmit={({ name, description, type, ...values }) => {
          const logDrainValues = {
            name,
            description: description || '',
            type,
            config: values as AuditLogDrainConfig,
            id: selectedLogDrain?.id,
            slug,
            token: selectedLogDrain?.token,
          }

          if (mode === 'create') {
            setPendingLogDrainValues(logDrainValues)
            setIsCreateConfirmModalOpen(true)
          } else {
            if (!selectedLogDrain?.token) {
              toast.error('Audit log drain token is required')
              return
            }
            updateLogDrain(logDrainValues)
          }
        }}
      />

      <LogDrainsList
        allowedTypes={['webhook']}
        showPricing={false}
        isTesting={isTesting}
        onEditDrain={(drain) => {
          setSelectedLogDrain(drain)
          setMode('update')
          setOpen(true)
        }}
        logDrains={logDrains}
        isLoading={isLoadingDrains}
        isError={isError}
        error={error}
        isDeleting={isDeleting}
        onNewDrainClick={handleNewClick}
        onDeleteDrain={(drain) => {
          deleteLogDrain({ token: drain.token, slug })
          track('audit_log_drain_removed', { destination: drain.type })
        }}
        onTestDrain={(drain) => testLogDrain({ token: drain.token, slug })}
      />

      <ConfirmationModal
        confirmLabel="Add destination"
        variant="default"
        title="Confirm Audit Log Drain Creation"
        visible={isCreateConfirmModalOpen}
        loading={createLoading}
        onConfirm={() => {
          if (pendingLogDrainValues && !createLoading) {
            createLogDrain(pendingLogDrainValues)
          }
        }}
        onCancel={() => {
          setIsCreateConfirmModalOpen(false)
          setPendingLogDrainValues(null)
        }}
      >
        <div className="text-foreground-light text-sm space-y-2">
          <p>
            You are about to create a new audit log drain destination:{' '}
            <span className="text-foreground">{pendingLogDrainValues?.name}</span>
          </p>
          <p>Are you sure you want to proceed?</p>
        </div>
      </ConfirmationModal>
    </div>
  )
}
