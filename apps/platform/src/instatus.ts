import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici'
import { captureMessage, init } from '@instatus/otel/node'

if (process.env.INSTATUS_API_KEY) {
  init({
    apiKey: process.env.INSTATUS_API_KEY,
    siteId: 'cmy03mhoc02ur13q6aikbl6ip',
    serviceName: 'openstead-platform',
    release: process.env.RENDER_GIT_COMMIT || process.env.GIT_SHA,
    environment: process.env.NODE_ENV,
    tracesSampleRate: 0.25,
    instrumentations: [
      new UndiciInstrumentation({
        ignoreRequestHook(request) {
          return String(request.origin) === 'https://otel.instatus.com'
        },
      }),
    ],
  })
  captureMessage('Openstead platform telemetry initialized', 'info')
}
