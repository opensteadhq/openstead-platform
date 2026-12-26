import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { getAccessToken } from 'common'
import { PropsWithChildren, useEffect, useState } from 'react'
import { cn, LogoLoader } from 'ui'

import { HalftoneBackground } from './HalftoneBackground'
import { useStatusBanner } from '@/components/layouts/AppLayout/useStatusBanner'
import {
  DestinationLogo,
  InterstitialLayout,
  LogoPair,
  SupabaseLogo,
} from '@/components/layouts/InterstitialLayout'
import { DisabledUntilHydrated } from '@/components/ui/DisabledUntilHydrated'
import { DocsButton } from '@/components/ui/DocsButton'
import { DynamicLink } from '@/components/ui/DynamicLink'
import { InlineLink } from '@/components/ui/InlineLink'
import { IdentityProviderIcon } from '@/components/ui/ProviderIcon'
import { useCustomContent } from '@/hooks/custom-content/useCustomContent'
import { useInboundBranding } from '@/hooks/misc/useInboundBranding'
import { useIsFeatureEnabled } from '@/hooks/misc/useIsFeatureEnabled'
import { useRoutePattern } from '@/hooks/misc/useRoutePattern'
import { BASE_PATH, DOCS_URL } from '@/lib/constants'
import { getProviderDisplay } from '@/lib/external-identity-providers'
import { auth, buildPathWithParams, getReturnToPath } from '@/lib/gotrue'
import { navigateToUrl } from '@/lib/navigation'

type SignInLayoutProps = {
  heading: string
  subheading: string
  showDisclaimer?: boolean
  logoLinkToMarketingSite?: boolean
  /**
   * When set, the layout can show a focused-provider interstitial or swap its default heading for
   * a destination-branded header (see {@link useInboundBranding}). The flow controls the verb
   * ("Sign in" vs "Sign up").
   */
  inboundFlow?: 'sign-in' | 'sign-up'
  /**
   * Set only on pages wrapped in `AuthenticationLayout`, which is the only place that actually
   * mounts the status banner above this layout. Elsewhere there's nothing rendered to reserve
   * space for, so the nav shouldn't shift down even if an incident is ongoing.
   */
  hasStatusBanner?: boolean
}

const TermsText = () => (
  <>
    By continuing, you agree to Openstead’s{' '}
    <InlineLink href="https://openstead.tech/terms">Terms of Service</InlineLink> and{' '}
    <InlineLink href="https://openstead.tech/privacy">Privacy Policy</InlineLink>, and to receive
    periodic emails with updates.
  </>
)

export const SignInLayout = ({
  heading,
  subheading,
  showDisclaimer = true,
  logoLinkToMarketingSite = false,
  inboundFlow,
  hasStatusBanner = false,
  children,
}: PropsWithChildren<SignInLayoutProps>) => {
  const navigate = useNavigate()
  const [isCheckingSession, setIsCheckingSession] = useState(true)
  const routePattern = useRoutePattern()
  const queryClient = useQueryClient()
  const statusBanner = useStatusBanner({ signedOut: true })
  const showIncidentBanner = hasStatusBanner && statusBanner.type !== 'hidden'

  const { destination, focusProvider } = useInboundBranding(inboundFlow)
  const { dashboardAuthLogoLinkUrl } = useCustomContent(['dashboard_auth:logo_link_url'])
  const marketingSiteUrl = dashboardAuthLogoLinkUrl ?? 'https://openstead.tech'

  const verb = inboundFlow === 'sign-up' ? 'Sign up' : 'Sign in'

  const { brandingLargeLogo: largeLogo, dashboardAuthShowTos: showTos } = useIsFeatureEnabled([
    'branding:large_logo',
    'dashboard_auth:show_tos',
  ])

  // This useEffect redirects the user to MFA if they're already halfway signed in
  useEffect(() => {
    let isUnmounted = false

    auth
      .initialize()
      .then(async ({ error }) => {
        if (error) {
          // if there was a problem signing in via the url, don't redirect
          return
        }

        const token = await getAccessToken()

        if (token) {
          const { data, error } = await auth.mfa.getAuthenticatorAssuranceLevel()
          if (error) {
            // if there was a problem signing in via the url, don't redirect
            return
          }
          if (isUnmounted) return

          if (data) {
            // we're already where we need to be
            if (routePattern === '/sign-in-recovery-code') {
              return
            }
            // we're already where we need to be
            if (routePattern === '/sign-in-mfa') {
              return
            }
            if (data.currentLevel !== data.nextLevel) {
              const redirectTo = buildPathWithParams('/sign-in-mfa')
              await navigateToUrl(navigate, redirectTo, { replace: true })
              return
            }
          }

          await queryClient.resetQueries()
          if (!isUnmounted) await navigateToUrl(navigate, getReturnToPath(), { replace: true })
        }
      })
      .catch(() => {}) // catch all errors thrown by auth methods
      .finally(() => {
        if (!isUnmounted) setIsCheckingSession(false)
      })

    return () => {
      isUnmounted = true
    }
  }, [])

  if (inboundFlow && isCheckingSession) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <LogoLoader />
      </div>
    )
  }

  // Focused provider: render a dedicated single-provider interstitial (same card layout as the
  // external-identity flows). When we also know the destination the inbound link is returning the
  // user to, frame the screen around it.
  if (inboundFlow && focusProvider) {
    return (
      <InterstitialLayout
        logo={
          <LogoPair
            left={
              <DestinationLogo
                icon={
                  destination?.icon ?? (
                    <IdentityProviderIcon
                      display={getProviderDisplay(focusProvider.id)}
                      size={28}
                    />
                  )
                }
                name={destination?.displayName ?? focusProvider.displayName}
              />
            }
            right={<SupabaseLogo />}
          />
        }
        title={destination ? `Continue to ${destination.displayName}` : `${verb} to Openstead`}
        description={
          destination
            ? `${verb} to Openstead using your ${focusProvider.displayName} account`
            : `Use your ${focusProvider.displayName} account to continue`
        }
        footer={
          showDisclaimer && showTos ? (
            <p className="text-xs text-foreground-lighter">
              <TermsText />
            </p>
          ) : undefined
        }
      >
        <div className="px-6 pb-6">
          <DisabledUntilHydrated>{children}</DisabledUntilHydrated>
        </div>
      </InterstitialLayout>
    )
  }

  // Destination known but no focused provider: keep the regular screen but brand its heading.
  const brandedDestination = inboundFlow ? destination : undefined
  const brandedHeading = brandedDestination
    ? `${verb} to continue to ${brandedDestination.displayName}`
    : undefined

  return (
    <>
      <div className="relative flex flex-col bg-alternative min-h-screen">
        <div
          className={cn(
            'absolute top-0 z-10 w-full px-8 mx-auto sm:px-6 lg:px-8',
            showIncidentBanner ? 'mt-14' : 'mt-6'
          )}
        >
          <nav className="relative flex items-center justify-between sm:h-10">
            <div className="flex items-center grow shrink-0 lg:grow-0">
              <div className="flex items-center justify-between w-full md:w-auto">
                <DynamicLink href={logoLinkToMarketingSite ? marketingSiteUrl : '/organizations'}>
                  <img
                    src={`${BASE_PATH}/img/openstead/wordmark-black.svg`}
                    alt="Openstead Logo"
                    className={cn('dark:hidden', largeLogo ? 'h-[48px]' : 'h-[24px]')}
                  />
                  <img
                    src={`${BASE_PATH}/img/openstead/wordmark-white.svg`}
                    alt="Openstead Logo"
                    className={cn('hidden dark:block', largeLogo ? 'h-[48px]' : 'h-[24px]')}
                  />
                </DynamicLink>
              </div>
            </div>

            <div className="flex items-center gap-3 md:ml-10 md:pr-4">
              <DocsButton
                abbrev={false}
                href={`${DOCS_URL}`}
                className="border-strong bg-background text-foreground"
              />
            </div>
          </nav>
        </div>

        <div className="flex flex-1 h-full">
          <main className="flex flex-col items-center flex-1 shrink-0 px-5 pt-16 pb-8 border-r shadow-lg bg-studio border-default">
            <div className="flex-1 flex flex-col justify-center w-[330px] sm:w-[384px]">
              {brandedDestination ? (
                <div className="mb-10 flex flex-col items-center gap-5 text-center">
                  <LogoPair
                    left={
                      <DestinationLogo
                        icon={brandedDestination.icon}
                        name={brandedDestination.displayName}
                      />
                    }
                    right={<SupabaseLogo />}
                  />
                  <h1 className="text-balance lg:text-2xl">{brandedHeading}</h1>
                </div>
              ) : (
                <div className="mb-10">
                  <h1 className="mt-8 mb-2 lg:text-3xl">{heading}</h1>
                  <h2 className="text-sm text-foreground-light">{subheading}</h2>
                </div>
              )}

              <DisabledUntilHydrated>{children}</DisabledUntilHydrated>
            </div>

            {showDisclaimer && showTos && (
              <div className="text-center text-balance">
                <p className="text-xs text-foreground-lighter sm:mx-auto sm:max-w-sm">
                  <TermsText />
                </p>
              </div>
            )}
          </main>

          <HalftoneBackground />
        </div>
      </div>
    </>
  )
}
