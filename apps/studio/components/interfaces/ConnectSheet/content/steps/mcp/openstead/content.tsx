import { useParams } from 'common'
import { CodeBlock } from 'ui-patterns/CodeBlock'

import type { StepContentProps } from '@/components/interfaces/ConnectSheet/Connect.types'
import { useTrackConnectCopy } from '@/components/interfaces/ConnectSheet/useTrackConnectCopy'
import { InlineLink } from '@/components/ui/InlineLink'
import { API_URL } from '@/lib/constants'

function OpensteadMcpContent({ state }: StepContentProps) {
  const { ref } = useParams()
  const trackCopy = useTrackConnectCopy(state)
  if (!ref || !API_URL) return null

  const url = `${API_URL.replace(/\/$/, '')}/platform/projects/${encodeURIComponent(ref)}/mcp`
  let value
  let language: 'bash' | 'json' | 'toml' = 'bash'
  let location

  switch (state.mcpClient) {
    case 'claude-code':
      value = `claude mcp add --scope local --transport http openstead "${url}" --header "Authorization: Bearer $OPENSTEAD_MCP_TOKEN"\nclaude mcp get openstead`
      break
    case 'cursor':
      language = 'json'
      location = '~/.cursor/mcp.json'
      value = JSON.stringify(
        {
          mcpServers: {
            openstead: { url, headers: { Authorization: 'Bearer ${env:OPENSTEAD_MCP_TOKEN}' } },
          },
        },
        null,
        2
      )
      break
    case 'vscode':
      language = 'json'
      location = 'MCP: Open User Configuration'
      value = JSON.stringify(
        {
          servers: {
            openstead: {
              type: 'http',
              url,
              headers: { Authorization: 'Bearer ${env:OPENSTEAD_MCP_TOKEN}' },
            },
          },
        },
        null,
        2
      )
      break
    default:
      language = 'toml'
      location = '~/.codex/config.toml'
      value = `[mcp_servers.openstead]\nurl = "${url}"\nbearer_token_env_var = "OPENSTEAD_MCP_TOKEN"`
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-foreground-light">
        In <InlineLink href="/account/tokens">Access Tokens</InlineLink>, create a scoped token for
        your organization with read access to Project settings. Set it as
        <code className="mx-1">OPENSTEAD_MCP_TOKEN</code> in the environment that launches your
        client.
      </p>
      {location && (
        <p className="text-sm text-foreground-light">
          Add this server in <code>{location}</code>.
        </p>
      )}
      <CodeBlock
        language={language}
        value={value}
        hideLineNumbers
        onCopyCallback={() => trackCopy('Command Line')}
      />
      <p className="text-sm text-foreground-light">
        Reconnect and run <code>get_project</code> to confirm the project, then run{' '}
        <code>list_tables</code> to see its public tables and views.
      </p>
    </div>
  )
}

export default OpensteadMcpContent
