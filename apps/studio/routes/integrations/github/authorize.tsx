import { createFileRoute } from '@tanstack/react-router'
import { useParams } from 'common'
import { useEffect, useRef } from 'react'

import { useGitHubAuthorizationCreateMutation } from '@/data/integrations/github-authorization-create-mutation'

export const Route = createFileRoute('/integrations/github/authorize')({
  component: GitHubIntegrationAuthorize,
})

// Top-level rather than under _app: this page renders bare, without
// AppLayout/DefaultLayout.
function GitHubIntegrationAuthorize() {
  const { code, state, setup_action, error } = useParams()
  const started = useRef(false)
  const invalidCallback = Boolean(error) || ((!code || !state) && setup_action !== 'install')

  const { mutate, isSuccess, isError, isPending } = useGitHubAuthorizationCreateMutation({
    onSuccess() {
      window.close()
    },
  })

  useEffect(() => {
    if (started.current || invalidCallback) return
    started.current = true
    if (code && state) {
      mutate({ code, state })
    } else if (setup_action === 'install') {
      window.close()
    }
  }, [code, state, mutate, setup_action, invalidCallback])

  return (
    <div className="h-screen flex flex-col justify-center items-center gap-4">
      <h2>
        {invalidCallback || isError
          ? 'GitHub authorization was not completed'
          : 'Completing GitHub Authorization...'}
      </h2>

      {invalidCallback && <p>Close this window and connect GitHub again from Openstead.</p>}

      {isSuccess && <p>You can now close this window.</p>}
      {isPending && <p>Authorizing...</p>}
      {isError && <p>Unable to authorize. Please try again.</p>}
    </div>
  )
}
