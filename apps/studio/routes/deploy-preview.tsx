import { createFileRoute, notFound } from '@tanstack/react-router'

import { deploySearch } from '@/components/interfaces/Organization/Deploy/DeployNavigation'
import { DeployWorkspace } from '@/components/interfaces/Organization/Deploy/DeployWorkspace'

export const Route = createFileRoute('/deploy-preview')({
  beforeLoad: () => {
    if (!import.meta.env.DEV) throw notFound()
  },
  validateSearch: deploySearch,
  component: Preview,
})
function Preview() {
  return <DeployWorkspace base="/deploy-preview" search={Route.useSearch()} preview />
}
