export type PrometheusSample = { name: string; labels: Record<string, string>; value: number }
export function parseRealtimeMetrics(text: string): PrometheusSample[] {
  return text.split('\n').flatMap((line) => {
    const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+([-+\deE.]+)(?:\s+\d+)?$/.exec(line)
    if (!m) return []
    const value = Number(m[3])
    if (!Number.isFinite(value)) return []
    const labels = Object.fromEntries(
      [...String(m[2] ?? '').matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g)].map((v) => [
        v[1],
        v[2].replace(/\\(["\\])/g, '$1'),
      ])
    )
    return [{ name: m[1], labels, value }]
  })
}
export function realtimeHealthFindings(
  samples: readonly PrometheusSample[],
  limit: number,
  baseline?: readonly PrometheusSample[]
) {
  const sum = (name: string, filter: (r: PrometheusSample) => boolean = () => true) =>
    samples.filter((r) => r.name === name && filter(r)).reduce((n, r) => n + r.value, 0)
  const prior = (name: string, filter: (r: PrometheusSample) => boolean) =>
    baseline?.filter((r) => r.name === name && filter(r)).reduce((n, r) => n + r.value, 0) ?? 0
  const findings: { name: string; detail: string; metadata: Record<string, unknown> }[] = []
  const connected = sum('realtime_connections_global_connected_cluster')
  if (limit > 0 && connected >= limit * 0.9)
    findings.push({
      name: 'realtime_concurrent_users_near_limit',
      detail: 'Realtime concurrent clients reached 90% of the configured limit.',
      metadata: { connected, limit },
    })
  const timeout = (r: PrometheusSample) =>
    /authorization.*timeout|rls.*timeout/.test(r.labels.reason ?? '')
  const timeouts =
    sum('realtime_client_requests_total', timeout) -
    prior('realtime_client_requests_total', timeout)
  if (baseline && timeouts > 0)
    findings.push({
      name: 'realtime_authorization_timeouts',
      detail: 'Realtime reported authorization timeouts since the previous health sample.',
      metadata: { timeouts },
    })
  const changes = (r: PrometheusSample) => r.labels.request === 'postgres_changes'
  const current = sum('realtime_client_requests_total', changes),
    previous = prior('realtime_client_requests_total', changes)
  if (baseline && previous > 0 && current - previous >= 100 && current - previous > previous * 2)
    findings.push({
      name: 'realtime_postgres_changes_spike',
      detail:
        'Postgres Changes subscription requests increased sharply since the previous health sample.',
      metadata: { requests: current - previous, previous_total: previous },
    })
  return findings
}
