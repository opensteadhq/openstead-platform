import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici'
import { captureMessage, init } from '@instatus/otel/node'
import { metrics } from '@opentelemetry/api'
import { filterInstatusStudioEvent } from './lib/instatus-error-policy'

if (process.env.INSTATUS_API_KEY) {
  init({
    apiKey: process.env.INSTATUS_API_KEY,
    siteId: 'cmy03mhoc02ur13q6aikbl6ip',
    serviceName: 'openstead-studio',
    release: process.env.RENDER_GIT_COMMIT || process.env.VERCEL_GIT_COMMIT_SHA || process.env.INSTATUS_BUILD_RELEASE || process.env.NEXT_PUBLIC_COMMIT_SHA,
    environment: process.env.NODE_ENV,
    tracesSampleRate: 0.25,
    instrumentations: [
      new UndiciInstrumentation({
        ignoreRequestHook(request) {
          return String(request.origin) === 'https://otel.instatus.com'
        },
      }),
    ],
    beforeSend: (event, hint) => filterInstatusStudioEvent(event, hint.originalException),
  })
  const meter = metrics.getMeter('openstead-studio')
  meter.createObservableGauge('process.memory.usage', { unit: 'By' }).addCallback((result) => {
    result.observe(process.memoryUsage.rss())
  })
  captureMessage('Openstead Studio telemetry initialized', 'info')
}
