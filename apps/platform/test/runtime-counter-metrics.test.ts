import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseRuntimeCounters, counterRates } from '../src/runtime-counter-metrics.ts'
test('cgroup and network deltas produce per-second project metrics', () => {
  const a = parseRuntimeCounters(
    'usage_usec 100000\nuser_usec 60000\nsystem_usec 40000\nSECTION\n8:0 rbytes=100 wbytes=200 rios=2 wios=3\nSECTION\neth0: 100 0 0 0 0 0 0 0 200 0',
    1000
  )
  const b = {
    ...a,
    time: 3000,
    cpuTotal: 1100000,
    cpuUser: 660000,
    cpuSystem: 440000,
    networkIn: 300,
    networkOut: 600,
    readBytes: 500,
    writeBytes: 800,
    reads: 6,
    writes: 9,
  }
  const r = counterRates(a, b, 2)
  assert.equal(r.cpu_usage_busy_user, 15)
  assert.equal(r.cpu_usage_busy_system, 10)
  assert.equal(r.cpu_usage_busy_idle, 75)
  assert.equal(r.network_receive_bytes, 100)
  assert.equal(r.network_transmit_bytes, 200)
  assert.equal(r.disk_iops_read, 2)
  assert.equal(r.disk_bytes_written, 300)
  assert.throws(() => counterRates(a, a, 1))
  assert.throws(() => parseRuntimeCounters('invalid', 1))
})
