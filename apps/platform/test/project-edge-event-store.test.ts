import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EdgeEventStore, nativeEdgeEvent } from '../src/project-edge-event-store.ts'
test('native event ingestion is durable and deduplicates replayed Docker lines', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'openstead-edge-events-')),
    path = join(directory, 'events.sqlite')
  let store = new EdgeEventStore(path)
  try {
    const event = nativeEdgeEvent.parse({
      timestamp: new Date().toISOString(),
      event_type: 'Shutdown',
      event: {
        reason: 'EarlyDrop',
        cpu_time_used: 7,
        memory_used: { total: 15000, heap: 12000, external: 3000 },
      },
      metadata: {
        service_path: '/functions/source',
        execution_id: '00000000-0000-4000-8000-000000000001',
      },
    })
    const batch = [{ id: 'docker-line-id', cursor: '2026-12-24T12:00:00.123456789Z', event }]
    store.ingest('container', 'function', 'deployment', batch)
    store.close()
    store = new EdgeEventStore(path)
    store.ingest('container', 'function', 'deployment', batch)
    assert.equal(store.db.prepare('select count(*) as count from events').get()?.count, 1)
    assert.equal(store.db.prepare('select cpu,memory from events').get()?.cpu, 7)
    assert.equal(store.db.prepare('select cpu,memory from events').get()?.memory, 15000)
    assert.equal(store.cursor('container'), batch[0].cursor)
  } finally {
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})
