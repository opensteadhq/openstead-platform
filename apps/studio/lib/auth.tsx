import { isAuthImplicitGrantRedirectError } from '@supabase/auth-js'
import { useQueryClient } from '@tanstack/react-query'
import {
  AuthProvider as AuthProviderInternal,
  clearLocalStorage,
  gotrueClient,
  posthogClient,
  resetServerTelemetryCookies,
  useAuth,
  useAuthError,
} from 'common'
import { PropsWithChildren, useCallback, useEffect } from 'react'
import { toast } from 'sonner'

import { BASE_PATH, GOTRUE_ERRORS, IS_PLATFORM } from './constants'
import { MARKETING_SESSION_COOKIE, MARKETING_SESSION_PATH } from './marketing-session'
import { useAiAssistantStateSnapshot } from '@/state/ai-assistant-state'

const ERRORS_TO_SKIP_TOASTS = ['provider_email_needs_verification', 'email_exists']

const AuthErrorToaster = ({ children }: PropsWithChildren) => {
  const error = useAuthError()

  useEffect(() => {
    if (error !== null) {
      // Check for unverified GitHub users after a GitHub sign in
      if (error.message === GOTRUE_ERRORS.UNVERIFIED_GITHUB_USER) {
        toast.error(
          'Please verify your email on GitHub first, then reach out to us at support@openstead.tech to log into the dashboard'
        )
        return
      }

      if (
        isAuthImplicitGrantRedirectError(error) &&
        ERRORS_TO_SKIP_TOASTS.includes(error.details?.code ?? '')
      ) {
        // [Joshen] Don't show an error toast in this case, should be handled in the UI
        return
      }

      toast.error(error.message)
    }
  }, [error])

  return children
}

function MarketingSessionHint() {
  const { session, isLoading } = useAuth()

  useEffect(() => {
    if (!IS_PLATFORM || isLoading || window.location.protocol !== 'https:') return
    const maxAge = session?.expires_at
      ? Math.max(0, session.expires_at - Math.floor(Date.now() / 1000))
      : 86400
    document.cookie = `${MARKETING_SESSION_COOKIE}=${session ? '1' : '0'}; Path=${BASE_PATH}${MARKETING_SESSION_PATH}; Max-Age=${maxAge}; Secure; SameSite=Lax`
  }, [session, isLoading])

  return null
}

export const AuthProvider = ({ children }: PropsWithChildren) => {
  return (
    <AuthProviderInternal alwaysLoggedIn={!IS_PLATFORM}>
      <MarketingSessionHint />
      <AuthErrorToaster>{children}</AuthErrorToaster>
    </AuthProviderInternal>
  )
}

export function useSignOut() {
  const queryClient = useQueryClient()
  const { clearStorage: clearAssistantStorage } = useAiAssistantStateSnapshot()

  return useCallback(async () => {
    const { data, error } = await gotrueClient.getSession()
    const wasSignedIn = data.session !== null || error !== null
    const result = await gotrueClient.signOut()
    if (result.error) throw result.error
    // Preserve the anonymous id when resetting a timed-out session without a signed-in user.
    if (wasSignedIn) await resetServerTelemetryCookies()
    posthogClient.reset()
    clearLocalStorage()
    // Clear Assistant IndexedDB
    await clearAssistantStorage()
    queryClient.clear()

    return result
  }, [queryClient, clearAssistantStorage])
}
