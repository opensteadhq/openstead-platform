import { init } from '@instatus/otel/browser/tracing'
import { BROWSER_NOISE_IGNORE_ERRORS, BROWSER_TRANSLATION_DOM_ERRORS } from 'common/sentry'
import { hasConsented } from 'common/consent-state'

import { browserKey, release, serviceName } from '@/lib/instatus'
import { filterInstatusStudioEvent } from '@/lib/instatus-error-policy'

let initialized = false

export function initInstatusBrowser() {
  if (typeof window === 'undefined' || initialized) return
  initialized = true
  init({
    dsn: 'https://b85350ea81b9e8191cdbe427d75b5e2054e6@api.dashboard.instatus.com/sentry/1',
    browserKey,
    serviceName,
    release,
    environment: import.meta.env.MODE,
    tracesSampleRate: 0.25,
    tracePropagationTargets: [/^https:\/\/app\.openstead\.tech\//],
    ignoreErrors: [...BROWSER_NOISE_IGNORE_ERRORS, ...BROWSER_TRANSLATION_DOM_ERRORS],
    beforeSend(event, hint) {
      if (!hasConsented()) return null
      return filterInstatusStudioEvent(event, hint.originalException)
    },
  })
}
