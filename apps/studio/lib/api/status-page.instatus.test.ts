import { afterEach, describe, expect, test, vi } from 'vitest'

import { getInstatusPage } from './status-page.instatus'

afterEach(() => vi.unstubAllGlobals())

describe('Instatus summary', () => {
  test.each(['UP', 'HASISSUES', 'UNDERMAINTENANCE'])(
    'maps %s without presenting an outage as healthy',
    async (status) => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(Response.json({ page: { name: 'Openstead', status } }))
      )
      const result = await getInstatusPage()
      expect(result.page_url).toBe('https://status.openstead.tech')
      expect(result.ongoing_incidents).toHaveLength(status === 'HASISSUES' ? 1 : 0)
      expect(result.in_progress_maintenances).toHaveLength(status === 'UNDERMAINTENANCE' ? 1 : 0)
    }
  )

  test('rejects failed or unrecognized provider responses', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 503 })))
    await expect(getInstatusPage()).rejects.toThrow()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ page: { name: 'Openstead', status: 'UNKNOWN' } }))
    )
    await expect(getInstatusPage()).rejects.toThrow()
  })
})
