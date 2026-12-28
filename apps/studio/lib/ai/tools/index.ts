import { ToolSet, tool } from 'ai'
import { z } from 'zod'
import { API_URL } from '@/lib/constants'
import { IS_PLATFORM } from 'common'

import { filterToolsByOptInLevel } from '../tool-filter'
import { getMcpTools } from './mcp-tools'
import { buildLocalTools } from './registry.server'
import type { ToolRequirement } from './types'
import { AiOptInLevel } from '@/hooks/misc/useOrgOptedIntoAi'

export const getTools = async ({
  projectRef,
  connectionString,
  authorization,
  aiOptInLevel,
  accessToken,
  baseUrl,
  supportMode,
  isExplorerEnabled,
  signal,
}: {
  projectRef: string
  connectionString: string
  authorization?: string
  aiOptInLevel: AiOptInLevel
  accessToken?: string
  baseUrl?: string
  supportMode?: boolean
  // Notebooks haven't shipped yet — they live behind the Explorer feature flag, so the
  // assistant must not advertise list_notebooks/get_notebook until the caller confirms the
  // flag is on for this user.
  isExplorerEnabled?: boolean
  // Required: tools fetched from the remote MCP server hold an HTTP connection
  // that is closed when this signal aborts (i.e. when the request ends).
  signal: AbortSignal
}) => {
  const satisfied = new Set<ToolRequirement>()
  if (isExplorerEnabled) satisfied.add('explorer')
  if (supportMode) satisfied.add('supportMode')
  if (baseUrl) satisfied.add('baseUrl')

  const localTools = buildLocalTools(
    { projectRef, connectionString, authorization, aiOptInLevel, baseUrl },
    { environment: IS_PLATFORM ? 'platform' : 'self-hosted', satisfied }
  )

  let tools: ToolSet = {}

  if (IS_PLATFORM && accessToken) {
    try {
      tools = await getMcpTools({
        accessToken,
        projectRef,
        aiOptInLevel,
        signal,
      })
    } catch (error) {
      console.error('Failed to fetch MCP tools:', error)
    }
  }

  if (IS_PLATFORM && accessToken && process.env.NEXT_PUBLIC_OPENSTEAD_SERVER_ROUTING === 'true') {
    tools.query_logs = tool({
      description: 'Query Openstead project logs using a bounded read-only SELECT.',
      inputSchema: z.object({
        sql: z.string().min(1).max(20000),
        iso_timestamp_start: z.string().datetime().optional(),
        iso_timestamp_end: z.string().datetime().optional(),
      }),
      execute: async ({ sql, iso_timestamp_start, iso_timestamp_end }) => {
        const end = iso_timestamp_end ?? new Date().toISOString()
        const start = iso_timestamp_start ?? new Date(Date.parse(end) - 86400000).toISOString()
        const response = await fetch(
          `${API_URL?.replace('/platform', '')}/platform/projects/${encodeURIComponent(projectRef)}/analytics/endpoints/logs.all.otel`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ sql, iso_timestamp_start: start, iso_timestamp_end: end }),
            signal,
          }
        )
        if (!response.ok) return { error: { message: `Log query failed (HTTP ${response.status}).` } }
        const data = await response.json()
        return { result: data.result }
      },
    })
  }

  return filterToolsByOptInLevel({ ...tools, ...localTools }, aiOptInLevel)
}
