import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { dashboardOrigins } from '../src/dashboard-origins.ts'

const oldSite = 'https://app.openstead.tech'
const newSite = 'https://app.openstead.io'

test('dual hosting is opt-in and limited to production dashboard hosts', () => {
  assert.deepEqual(dashboardOrigins(oldSite), [oldSite])
  assert.deepEqual(dashboardOrigins(newSite), [newSite])
  assert.deepEqual(dashboardOrigins('http://localhost:3000', true), ['http://localhost:3000'])
  assert.deepEqual(dashboardOrigins(newSite, true), dashboardOrigins(oldSite, true))
})

test('preflight accepts both exact dashboard origins only', async () => {
  const app = new Hono()
  app.use('*', cors({ origin: dashboardOrigins(oldSite, true) }))
  for (const origin of [oldSite, newSite, newSite + '.example.org', 'null', 'http://app.openstead.io']) {
    const res = await app.request('/', { method: 'OPTIONS', headers: { origin } })
    assert.equal(
      res.headers.get('access-control-allow-origin'),
      [oldSite, newSite].includes(origin) ? origin : null
    )
  }
})
