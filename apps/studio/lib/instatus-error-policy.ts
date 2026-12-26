import type { Event } from '@instatus/otel/browser'

import { isNeverReportedError, isStudioError } from '@/lib/errors/studio-errors'

export function filterInstatusStudioEvent(event: Event, error: unknown): Event | null {
  if (isNeverReportedError(error)) return null
  if (!isStudioError(error)) return event
  if (error.sentryMessage !== error.message) {
    event.message = error.sentryMessage
    if (event.exception) {
      event.exception.values = event.exception.values.map((exception) => ({
        ...exception,
        value: error.sentryMessage,
        stacktrace: undefined,
      }))
    }
  }
  if (error.queryName) {
    event.tags.query_name = error.queryName
    event.tags.sql_state = error.sqlState ?? ''
  }
  return event
}
