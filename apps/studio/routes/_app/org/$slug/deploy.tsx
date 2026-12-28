import { createFileRoute } from '@tanstack/react-router'

import { deploySearch } from '@/components/interfaces/Organization/Deploy/DeployNavigation'
import { DeployWorkspace } from '@/components/interfaces/Organization/Deploy/DeployWorkspace'

export const Route = createFileRoute('/_app/org/$slug/deploy')({
  validateSearch: deploySearch,
  component: DeployPage,
  staticData: { orgLayoutTitle: 'Deploy' },
})

function DeployPage() {
  const { slug } = Route.useParams()
  return <DeployWorkspace key={slug} base={'/org/' + slug + '/deploy'} search={Route.useSearch()} />
}
