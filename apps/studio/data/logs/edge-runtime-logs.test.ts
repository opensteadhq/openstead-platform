import { QueryClient } from '@tanstack/react-query'
import { HttpResponse } from 'msw'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { z } from 'zod'

import { isNativeEdgeLogSearch } from './edge-runtime-logs'
import { getLegacyEdgeRuntimeLogs } from './legacy-edge-runtime-logs'
import { unifiedLogAttributesQueryOptions } from './unified-log-attributes-query'
import { getUnifiedLogsCount } from './unified-logs-count-query'
import { getUnifiedLogs } from './unified-logs-infinite-query'
import { getEdgeFunctionLogsScope } from '@/components/interfaces/Functions/EdgeFunctionOverview/EdgeFunctionOverview.utils'
import { createUnifiedLogsSearch } from '@/components/interfaces/UnifiedLogs/UnifiedLogs.utils'
import { addAPIMock } from '@/tests/lib/msw'
const functionId = '00000000-0000-4000-8000-000000000001'
const timestamp = Date.parse('2026-12-24T10:00:00Z') * 1000
const row = {
  id: 'event-id',
  timestamp,
  log_type: 'edge function runtime',
  level: 'error',
  status: null,
  method: null,
  pathname: null,
  event_message: 'Expected failure',
  log_count: null,
  logs: null,
  metadata: { function_id: functionId },
}
const search = () =>
  createUnifiedLogsSearch(
    { date: [new Date('2026-12-24T09:59:00Z'), new Date('2026-12-24T10:01:00Z')] },
    getEdgeFunctionLogsScope(functionId)
  )
describe('Openstead function log transport', () => {
  beforeEach(() => vi.stubEnv('NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING', 'true'))
  afterEach(() => vi.unstubAllEnvs())
  it('routes the original combined gateway/database selection and rejects unsupported sources', () => {
    expect(
      isNativeEdgeLogSearch({
        ...search(),
        scope: undefined,
        filter: ['log_type:in:edge,postgres'],
      })
    ).toBe(true)
    expect(
      isNativeEdgeLogSearch({
        ...search(),
        scope: undefined,
        filter: ['log_type:in:postgres,pipeline'],
      })
    ).toBe(false)
  })
  it('routes pipeline ID filters through the project collector', () => {
    expect(
      isNativeEdgeLogSearch({
        ...search(),
        scope: undefined,
        filter: ['log_type:eq:pipelines', 'pipeline_id:eq:43c6504ab090d48a694de4d5'],
      })
    ).toBe(true)
  })
  it('routes project-wide function output through the service collector', async () => {
    addAPIMock({
      method: 'post',
      path: '/platform/projects/:ref/runtime/logs',
      response: { result: [row], error: null },
    })
    const result = await getUnifiedLogs({
      projectRef: 'project-ref',
      search: {
        ...search(),
        scope: undefined,
        filter: ['log_type:in:edge function,edge function runtime'],
      },
      pageParam: undefined,
    })
    expect(result.data[0].event_message).toBe('Expected failure')
  })
  it('loads native attributes without calling the analytics SQL endpoint', async () => {
    addAPIMock({
      method: 'post',
      path: '/platform/projects/:ref/runtime/logs',
      response: {
        result: [{ ...row, log_type: 'postgres', metadata: { container: 'test-db' } }],
        error: null,
      },
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    try {
      const result = await client.fetchQuery(
        unifiedLogAttributesQueryOptions({
          projectRef: 'project-ref',
          logId: 'event-id',
          source: 'postgres_logs',
          logTimestampMs: timestamp / 1000,
        })
      )
      expect(result).toEqual({ source: 'postgres_logs', log_attributes: { container: 'test-db' } })
    } finally {
      client.clear()
    }
  })
  it('keeps severity-only searches on the native collector', async () => {
    addAPIMock({
      method: 'post',
      path: '/platform/projects/:ref/runtime/logs',
      response: async ({ request }) => {
        const body = z
          .object({
            filters: z.array(
              z.object({ column: z.string(), operator: z.string(), value: z.string() })
            ),
          })
          .parse(await request.json())
        expect(body.filters).toContainEqual({ column: 'level', operator: 'eq', value: 'error' })
        expect(body.filters).toContainEqual({
          column: 'log_type',
          operator: 'in',
          value: 'edge,postgres',
        })
        return HttpResponse.json({ result: [{ ...row, log_type: 'postgres' }], error: null })
      },
    })
    const result = await getUnifiedLogs({
      projectRef: 'project-ref',
      search: { ...search(), scope: undefined, filter: ['level:eq:error'] },
      pageParam: undefined,
    })
    expect(result.data[0].level).toBe('error')
  })
  it('routes native database logs through the service collector', async () => {
    addAPIMock({
      method: 'post',
      path: '/platform/projects/:ref/runtime/logs',
      response: async ({ request }) => {
        const body = z
          .object({ filters: z.array(z.object({ column: z.string(), value: z.string() })) })
          .parse(await request.json())
        expect(body.filters).toContainEqual({ column: 'log_type', value: 'postgres' })
        return HttpResponse.json({ result: [{ ...row, log_type: 'postgres' }], error: null })
      },
    })
    const result = await getUnifiedLogs({
      projectRef: 'project-ref',
      search: { ...search(), scope: undefined, filter: ['log_type:eq:postgres'] },
      pageParam: undefined,
    })
    expect(result.data[0].log_type).toBe('postgres')
    expect(result.data[0].status).toBeNull()
    expect('metadata' in result.data[0] ? result.data[0].metadata : null).toEqual({
      function_id: functionId,
    })
  })
  it('carries a timestamp/id cursor without dropping precision and preserves the row schema', async () => {
    addAPIMock({
      method: 'post',
      path: '/platform/projects/:ref/functions/logs',
      response: async ({ request }) => {
        const body = z
          .object({
            function_id: z.string(),
            before: z.object({ id: z.string(), timestamp: z.number() }),
          })
          .parse(await request.json())
        expect(body.function_id).toBe(functionId)
        expect(body.before).toEqual({ id: 'previous', timestamp: timestamp + 1 })
        return HttpResponse.json<{ result: Record<string, unknown>[]; error: null }>({
          result: [row],
          error: null,
        })
      },
    })
    const result = await getUnifiedLogs({
      projectRef: 'project-ref',
      search: search(),
      pageParam: {
        cursor: timestamp / 1000,
        direction: 'next',
        row: { id: 'previous', timestamp: timestamp + 1 },
      },
    })
    expect(result.data[0].id).toBe('event-id')
    expect(result.data[0].date.toISOString()).toBe('2026-12-24T10:00:00.000Z')
  })
  it('reads native facets for the original count controls', async () => {
    addAPIMock({
      method: 'post',
      path: '/platform/projects/:ref/functions/logs',
      response: async ({ request }) => {
        expect(z.object({ kind: z.string() }).parse(await request.json()).kind).toBe('facets')
        return HttpResponse.json<{ result: Record<string, unknown>[]; error: null }>({
          result: [
            { facet: 'total', value: 'all', count: 1 },
            { facet: 'level', value: 'error', count: 1 },
          ],
          error: null,
        })
      },
    })
    const result = await getUnifiedLogsCount({ projectRef: 'project-ref', search: search() })
    expect(result.totalRowCount).toBe(1)
    expect(result.facets.level.rows).toEqual([{ value: 'error', total: 1 }])
  })
  it('keeps the original legacy log row and metadata shape', async () => {
    addAPIMock({
      method: 'post',
      path: '/platform/projects/:ref/functions/logs',
      response: { result: [row], error: null },
    })
    const result = await getLegacyEdgeRuntimeLogs({
      projectRef: 'project-ref',
      filters: { 'metadata.function_id': functionId },
      start: '2026-12-24T09:59:00Z',
      end: '2026-12-24T10:01:00Z',
      table: 'function_logs',
    })
    expect(result.result[0]).toMatchObject({
      timestamp,
      event_message: 'Expected failure',
      metadata: [{ function_id: functionId, level: 'error' }],
    })
  })
})
