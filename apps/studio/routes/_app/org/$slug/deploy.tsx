import { createFileRoute } from '@tanstack/react-router'
import { PageContainer } from 'ui-patterns/PageContainer'

import { DeployIcon } from '@/components/ui/DeployIcon'

export const Route = createFileRoute('/_app/org/$slug/deploy')({
  component: DeployPage,
  staticData: {
    orgLayoutTitle: 'Deploy',
  },
})

function DeployPage() {
  return (
    <PageContainer className="pb-16 pt-8 sm:pt-12">
      <div className="flex items-center gap-2.5 border-b border-default pb-5 text-sm font-medium text-foreground">
        <DeployIcon size={19} />
        Deploy
      </div>

      <div className="flex flex-col items-start gap-3 pt-14 sm:pt-20">
        <h1 className="text-balance text-4xl font-semibold leading-tight tracking-tight text-foreground sm:text-5xl">
          Managed app hosting
        </h1>
        <p className="text-base text-foreground-light">Coming in 2027.</p>
      </div>
    </PageContainer>
  )
}
