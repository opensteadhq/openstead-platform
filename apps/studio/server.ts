import './instrument.server.mjs'

import { captureException, startSpan, withIsolationScope } from '@instatus/otel/node'
import handler, { createServerEntry, type ServerEntry } from '@tanstack/react-start/server-entry'

const requestHandler: ServerEntry = {
  fetch(request: Request) {
    return withIsolationScope(() => startSpan({ name: `studio ${request.method}` }, async (span) => {
      try {
        const response = await handler.fetch(request)
        span.setAttribute('http.response.status_code', response.status)
        if (response.status >= 500) span.setStatus({ code: 2 })
        return response
      } catch (error) {
        captureException(error)
        throw error
      }
    }))
  },
}

// eslint-disable-next-line no-restricted-exports
export default createServerEntry(requestHandler)
