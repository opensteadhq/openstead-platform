import { BoxPlus } from 'icons'
import { PlusIcon } from 'lucide-react'
import { EmptyStatePresentational } from 'ui-patterns/EmptyStatePresentational'

import { ButtonTooltip } from '@/components/ui/ButtonTooltip'
import { FGA_PERMISSIONS, useAsyncCheckPermissionsV2 } from '@/hooks/misc/useCheckPermissionsV2'

interface ComputeEmptyStateProps {
  onDeploy: () => void
}

export const ComputeEmptyState = ({ onDeploy }: ComputeEmptyStateProps) => {
  const { can: canDeployInstances } = useAsyncCheckPermissionsV2(
    FGA_PERMISSIONS.PROJECT.WORKERS_WRITE
  )

  return (
    <EmptyStatePresentational
      icon={BoxPlus}
      title="Deploy your first Compute instance"
      description="Run an isolated Compute instance with Dockerfile, Node.js or Deno."
    >
      <ButtonTooltip
        variant="primary"
        size="tiny"
        icon={<PlusIcon size={14} />}
        disabled={!canDeployInstances}
        onClick={onDeploy}
        tooltip={{
          content: {
            side: 'bottom',
            text: canDeployInstances
              ? undefined
              : 'You need additional permissions to deploy compute instances',
          },
        }}
      >
        Deploy
      </ButtonTooltip>
    </EmptyStatePresentational>
  )
}
