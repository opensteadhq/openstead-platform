import { createFileRoute } from '@tanstack/react-router'

import { DeployPage } from '@/components/interfaces/Organization/Deploy/DeployPage'

export const Route = createFileRoute('/_app/org/$slug/deploy')({
  component: DeployRoutePage,
  staticData: { orgLayoutTitle: 'Deploy' },
})

function DeployRoutePage() {
  const { slug } = Route.useParams()
  return <DeployPage key={slug} orgSlug={slug} />
}
