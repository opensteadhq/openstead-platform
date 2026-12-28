import { createFileRoute, notFound } from '@tanstack/react-router'

import { DeployPage } from '@/components/interfaces/Organization/Deploy/DeployPage'

export const Route = createFileRoute('/deploy-preview')({
  beforeLoad: () => {
    if (!import.meta.env.DEV) throw notFound()
  },
  component: () => <DeployPage isPreview />,
})
