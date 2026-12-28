import { createFileRoute } from '@tanstack/react-router'

import { DeployPage } from '@/components/interfaces/Organization/Deploy/DeployPage'

export const Route = createFileRoute('/_app/org/$slug/deploy')({
  component: DeployPage,
  staticData: { orgLayoutTitle: 'Deploy' },
})
