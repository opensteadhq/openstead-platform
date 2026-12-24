export type RuntimeCounters = {
  time: number
  cpuUser: number
  cpuSystem: number
  cpuTotal: number
  networkIn: number
  networkOut: number
  readBytes: number
  writeBytes: number
  reads: number
  writes: number
}
export function parseRuntimeCounters(text: string, time: number): RuntimeCounters {
  const [cpu, io, network] = text.split('SECTION')
  if (cpu === undefined || io === undefined || network === undefined)
    throw Error('Incomplete runtime counters')
  const values = Object.fromEntries(
    cpu
      .trim()
      .split('\n')
      .map((v) => v.trim().split(/\s+/))
  )
  const result: RuntimeCounters = {
    time,
    cpuUser: Number(values.user_usec),
    cpuSystem: Number(values.system_usec),
    cpuTotal: Number(values.usage_usec),
    networkIn: 0,
    networkOut: 0,
    readBytes: 0,
    writeBytes: 0,
    reads: 0,
    writes: 0,
  }
  for (const line of io.trim().split('\n').filter(Boolean)) {
    const fields = Object.fromEntries(
      line
        .trim()
        .split(/\s+/)
        .slice(1)
        .map((v) => v.split('='))
    )
    result.readBytes += Number(fields.rbytes ?? 0)
    result.writeBytes += Number(fields.wbytes ?? 0)
    result.reads += Number(fields.rios ?? 0)
    result.writes += Number(fields.wios ?? 0)
  }
  for (const line of network.split('\n')) {
    const parts = line.split(':')
    if (parts.length !== 2 || parts[0].trim() === 'lo') continue
    const fields = parts[1].trim().split(/\s+/)
    result.networkIn += Number(fields[0])
    result.networkOut += Number(fields[8])
  }
  if (Object.values(result).some((v) => !Number.isFinite(v) || v < 0))
    throw Error('Invalid runtime counters')
  return result
}
export function counterRates(
  before: RuntimeCounters,
  after: RuntimeCounters,
  cores: number
): Record<string, number> {
  const seconds = (after.time - before.time) / 1000
  if (seconds <= 0 || cores <= 0) throw Error('Invalid runtime sampling interval')
  const rate = (key: Exclude<keyof RuntimeCounters, 'time'>) =>
    after[key] >= before[key] ? (after[key] - before[key]) / seconds : 0
  // cgroup CPU counters account for the project, rather than the shared kernel's host CPU.
  const user = rate('cpuUser') / 10000 / cores,
    system = rate('cpuSystem') / 10000 / cores,
    total = rate('cpuTotal') / 10000 / cores
  return {
    cpu_usage_busy_user: user,
    cpu_usage_busy_system: system,
    cpu_usage_busy_other: Math.max(0, total - user - system),
    cpu_usage_busy_idle: Math.max(0, 100 - total),
    network_receive_bytes: rate('networkIn'),
    network_transmit_bytes: rate('networkOut'),
    disk_iops_read: rate('reads'),
    disk_iops_write: rate('writes'),
    disk_bytes_read: rate('readBytes'),
    disk_bytes_written: rate('writeBytes'),
  }
}
