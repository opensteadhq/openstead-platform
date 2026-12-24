import { Link } from '@tanstack/react-router'
import { useParams } from 'common'
import { Button } from 'ui'
import { Admonition } from 'ui-patterns/Admonition'

import { DocsButton } from '@/components/ui/DocsButton'
import { useHighAvailability } from '@/hooks/misc/useHighAvailability'
import { DOCS_URL } from '@/lib/constants'

export const LegacyAPIKeysRetirementNotice = () => {
  const { ref: projectRef } = useParams()
  const { isHighAvailability } = useHighAvailability()

  if (isHighAvailability) return null

  return (
    <Admonition
      type="default"
      layout="responsive"
      title="Migrate to publishable and secret API keys"
      description="Your existing legacy keys remain valid until you disable them."
      actions={
        <>
          <Button asChild variant="default">
            <Link to="/project/$ref/settings/api-keys/legacy" params={{ ref: projectRef ?? '_' }}>
              View legacy API keys
            </Link>
          </Button>
          <DocsButton
            href={`${DOCS_URL}/guides/getting-started/migrating-to-new-api-keys`}
            label="Migration guide"
            topic="Migrating to new API keys"
          />
        </>
      }
    />
  )
}
