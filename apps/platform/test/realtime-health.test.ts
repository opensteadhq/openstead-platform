import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseRealtimeMetrics, realtimeHealthFindings } from '../src/realtime-health.ts'
test('Realtime health reads native metrics without treating lifetime errors as new timeouts', () => {
  const text =
    'realtime_connections_global_connected_cluster 190\nrealtime_client_requests_total{request="join",reason="authorization_timeout"} 4\nrealtime_client_requests_total{request="postgres_changes",reason="none"} 10'
  const baseline = parseRealtimeMetrics(text)
  assert.equal(realtimeHealthFindings(baseline, 200).length, 1)
  assert.equal(realtimeHealthFindings(baseline, 200, baseline).length, 1)
  const next = parseRealtimeMetrics(text.replace('} 4', '} 5'))
  assert.ok(
    realtimeHealthFindings(next, 200, baseline).some(
      (r) => r.name === 'realtime_authorization_timeouts'
    )
  )
  assert.equal(parseRealtimeMetrics('# HELP ignored\nbad NaN').length, 0)
})
