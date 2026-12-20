import { useNavigate } from '@tanstack/react-router'
import { Loader2Icon } from 'lucide-react'
import { useEffect } from 'react'
import { toast } from 'sonner'

import { InlineLink } from '@/components/ui/InlineLink'
import { getIdentityProviderConfig } from '@/lib/external-identity-providers'
import { auth } from '@/lib/gotrue'
import { classifyApiError } from '@/lib/telemetry/funnel-errors'
import { useTrack } from '@/lib/telemetry/track'
import { useTrackFunnelError } from '@/lib/telemetry/use-track-funnel-error'

export const SignInPartner = () => {
  const navigate = useNavigate()
  const track = useTrack()
  const trackFunnelError = useTrackFunnelError()

  useEffect(() => {
    let isMounted = true

    ;(async () => {
      const params = new URLSearchParams(window.location.hash.substring(1))

      const partner = params.get('partner')
      const token = params.get('id_token')
      const nonce = params.get('nonce') ?? undefined

      const { data } = await auth.getSession()
      if (!isMounted) return
      if (token)
        window.history.replaceState(null, '', window.location.pathname + window.location.search)

      if (!data.session && partner && token) {
        if (partner !== 'google') {
          toast.error('This partner is not configured. Use GitHub, Google or email sign-in.')
          navigate({ to: '/sign-in', replace: true })
          return
        }
        // partner comes from the URL hash unauthenticated; only registry-known values may
        // enter the method vocabulary, anything else would let a crafted link poison it
        const knownPartner = getIdentityProviderConfig(partner)
        const method = knownPartner?.id ?? 'unregistered_partner'
        track('sign_in_submitted', {
          category: 'account',
          method,
        })
        try {
          const { error } = await auth.signInWithIdToken({
            provider: partner,
            token,
            ...(nonce ? { nonce } : {}),
          })
          if (error) throw error
          if (isMounted) navigate({ to: '/sign-in-mfa', search: { method }, replace: true })
        } catch (error: unknown) {
          trackFunnelError('signin', classifyApiError('signin', error), 'form')
          toast.error('Partner sign-in failed. Sign in again to continue.')
          if (isMounted) {
            navigate({ to: '/sign-in', replace: true })
          }
        }
      } else {
        navigate({ to: '/sign-in', replace: true })
      }
    })()

    return () => {
      isMounted = false
    }
  }, [])

  return (
    <div className="relative mx-auto w-full flex flex-col items-center justify-center gap-y-6">
      <Loader2Icon className="animate-spin" />
      <h2 className="text-lg text-center">Signing in to Openstead</h2>
      <p className="text-xs text-foreground-lighter text-center max-w-[220px] sm:max-w-full">
        By continuing, you agree to Openstead’s{' '}
        <InlineLink
          href="https://openstead.tech/terms"
          className="text-foreground-lighter hover:text-foreground"
        >
          Terms of Service
        </InlineLink>{' '}
        and{' '}
        <InlineLink
          href="https://openstead.tech/privacy"
          className="text-foreground-lighter hover:text-foreground"
        >
          Privacy Policy
        </InlineLink>
        .
      </p>
    </div>
  )
}
