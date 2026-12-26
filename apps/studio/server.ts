import './instrument.server.mjs'

import { captureException, startSpan, withIsolationScope } from '@instatus/otel/node'
import handler, { createServerEntry, type ServerEntry } from '@tanstack/react-start/server-entry'

import { BASE_PATH, IS_PLATFORM } from '@/lib/constants'
import { MARKETING_SESSION_PATH, marketingSessionResponse } from '@/lib/marketing-session'

const requestHandler: ServerEntry = {
  fetch(request: Request) {
    return withIsolationScope(() =>
      startSpan({ name: `studio ${request.method}` }, async (span) => {
        try {
          const response =
            IS_PLATFORM && new URL(request.url).pathname === `${BASE_PATH}${MARKETING_SESSION_PATH}`
              ? marketingSessionResponse(request)
              : await handler.fetch(request)
          span.setAttribute('http.response.status_code', response.status)
          if (response.status >= 500) span.setStatus({ code: 2 })
          return response
        } catch (error) {
          captureException(error)
          throw error
        }
      })
    )
  },
}

// eslint-disable-next-line no-restricted-exports
export default createServerEntry(requestHandler)
