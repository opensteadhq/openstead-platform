import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthLogStore } from '../src/project-auth-log-store.ts'
import { parseAuthLog } from '../src/project-auth-log-format.ts'

test('durable log cursor and events commit together, replay deduplicates and exact counts exceed preview limits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openstead-logs-')),
    path = join(dir, 'test.sqlite')
  let store = new AuthLogStore(path)
  try {
    const now = Date.now(),
      events = Array.from({ length: 1200 }, (_, index) => {
        const timestamp = new Date(now - 10000 + index).toISOString()
        return {
          timestamp,
          row: parseAuthLog(
            JSON.stringify({
              time: timestamp,
              request_id: String(index),
              msg: 'request completed',
              path: '/token',
              status: index % 2 ? 200 : 401,
              level: index % 2 ? 'info' : 'warning',
              access_token: 'secret',
            })
          )!,
        }
      })
    store.ingest('container-a', events)
    store.ingest('container-a', events)
    assert.equal(store.cursor('container-a'), events.at(-1)!.timestamp)
    store.close()
    store = new AuthLogStore(path)
    const q = {
      start: new Date(now - 20000).toISOString(),
      end: new Date(now + 1000).toISOString(),
      kind: 'count',
      limit: 100,
      filters: {},
    }
    assert.deepEqual(store.query(q), [{ count: 1200 }])
    assert.deepEqual(store.query({ ...q, filters: { status_code: { client_error: true } } }), [
      { count: 600 },
    ])
    const page = store.query({ ...q, kind: 'list', limit: 50 })
    assert.equal(page.length, 50)
    assert.doesNotMatch(JSON.stringify(page), /secret/)
    store.ingest('container-b', [
      { ...events[0], row: { ...events[0].row, id: 'different-container' } },
    ])
    assert.deepEqual(store.query(q), [{ count: 1201 }])
    store.retention(now + 8 * 86400000)
    assert.deepEqual(store.query(q), [{ count: 0 }])
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('same-timestamp bursts paginate without dropping or duplicating records', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openstead-cursor-')),
    store = new AuthLogStore(join(dir, 'test.sqlite'))
  try {
    const time = new Date().toISOString(),
      items = Array.from({ length: 350 }, (_, i) => ({
        timestamp: time,
        row: parseAuthLog(
          JSON.stringify({ time, request_id: String(i), msg: 'request completed', path: '/token' })
        )!,
      }))
    store.ingest('container', items)
    const q = {
      start: new Date(Date.now() - 10000).toISOString(),
      end: new Date(Date.now() + 10000).toISOString(),
      kind: 'list',
      limit: 100,
      filters: {},
    }
    const found = new Set<string>()
    let before: string | undefined
    for (let page = 0; page < 5; page++) {
      const rows = store.query({ ...q, before }) as { id: string; timestamp: number }[]
      for (const row of rows) {
        assert.ok(!found.has(row.id))
        found.add(row.id)
      }
      const last = rows.at(-1)
      if (!last) break
      before = `${last.timestamp}:${last.id}`
    }
    assert.equal(found.size, 350)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
