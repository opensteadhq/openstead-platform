import { z } from 'zod'

import type { StatusPageResponse } from '@/lib/status-page/status-page.schema'

const STATUS_ORIGIN = 'https://status.openstead.tech'
const summarySchema = z.object({
  page: z.object({
    name: z.string(),
    status: z.enum(['UP', 'HASISSUES', 'UNDERMAINTENANCE']),
  }),
})

export async function getInstatusPage(): Promise<StatusPageResponse> {
  const response = await fetch(`${STATUS_ORIGIN}/summary.json`, {
    signal: AbortSignal.timeout(5000),
    cache: 'no-store',
  })
  if (!response.ok) throw new Error('Openstead status provider is unavailable.')
  const { page } = summarySchema.parse(await response.json())
  const updatedAt = new Date().toISOString()
  const item = {
    id: 'instatus-summary',
    name: 'Openstead service disruption',
    url: STATUS_ORIGIN,
    last_update_at: updatedAt,
    last_update_message: 'View the status page for affected services and updates.',
    affected_components: [],
    visible: true,
    show_banner: true,
  }
  return {
    page_title: page.name,
    page_url: STATUS_ORIGIN,
    ongoing_incidents:
      page.status === 'HASISSUES'
        ? [{ ...item, status: 'investigating', current_worst_impact: 'partial_outage' }]
        : [],
    in_progress_maintenances:
      page.status === 'UNDERMAINTENANCE'
        ? [
            {
              ...item,
              name: 'Openstead maintenance',
              status: 'maintenance_in_progress',
              started_at: updatedAt,
            },
          ]
        : [],
    scheduled_maintenances: [],
  }
}
