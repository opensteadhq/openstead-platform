import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'

import { projectAdmin } from './project-connection-runtime.ts'
import { projectAccess } from './projects.ts'
import { authenticate, type Env } from './security.ts'

export const projectMcp = new Hono<Env>()
const path = '/platform/projects/:ref/mcp'
const versions = ['2025-11-25', '2025-06-18', '2025-03-26']
const message = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.unknown()).optional(),
})
const tools = [
  { name: 'get_project', description: 'Show the Openstead project for this connection.' },
  { name: 'list_tables', description: 'List up to 200 tables and views in the public schema.' },
].map((tool) => ({
  ...tool,
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
}))

projectMcp.get(path, (c) => c.body(null, 405))
projectMcp.delete(path, (c) => c.body(null, 405))
projectMcp.post(path, authenticate, bodyLimit({ maxSize: 16_384 }), async (c) => {
  if (!c.get('tokenGrant') || !c.req.header('authorization')?.startsWith('Bearer openstead_pat_'))
    throw new HTTPException(403, { message: 'Use a scoped Openstead personal access token.' })
  // Native MCP clients omit Origin. Browser clients must connect through a trusted local adapter.
  if (c.req.header('origin'))
    throw new HTTPException(403, { message: 'Browser origins are not accepted.' })
  const ref = z
    .string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(c.req.param('ref'))
  const project = await projectAccess(c.get('account').id, ref)
  if (project.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, {
      message: 'Complete MFA verification to access this organization.',
    })
  c.header('Cache-Control', 'no-store')

  const version = c.req.header('mcp-protocol-version')
  if (version && !versions.includes(version)) return c.body(null, 400)

  const parsed = message.safeParse(await c.req.json().catch(() => undefined))
  if (!parsed.success)
    return c.json(
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid MCP request.' } },
      400
    )
  const { id, method, params } = parsed.data
  if (id === undefined) return c.body(null, 202)

  const result = (value: unknown) => c.json({ jsonrpc: '2.0', id, result: value })
  const error = (code: number, message: string) =>
    c.json({ jsonrpc: '2.0', id, error: { code, message } })
  const toolResult = (value: unknown, isError = false) =>
    result({
      content: [{ type: 'text', text: JSON.stringify(value) }],
      ...(isError ? { isError } : {}),
    })

  if (method === 'initialize') {
    const requested = params?.protocolVersion
    return result({
      protocolVersion:
        typeof requested === 'string' && versions.includes(requested) ? requested : versions[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'openstead', version: '0.1.0' },
    })
  }
  if (method === 'ping') return result({})
  if (method === 'tools/list') return result({ tools })
  if (method !== 'tools/call') return error(-32601, 'Method not found.')
  if (
    !z.object({ name: z.string(), arguments: z.object({}).strict().optional() }).safeParse(params)
      .success
  )
    return error(-32602, 'This tool accepts no arguments.')
  if (params?.name === 'get_project') return toolResult({ ref: project.ref, name: project.name })
  if (params?.name !== 'list_tables') return error(-32602, 'Unknown tool.')
  if (project.status !== 'ACTIVE_HEALTHY' || !project.db_port || !project.runtime_secrets)
    return toolResult('Resume the project before listing tables.', true)

  const db = projectAdmin(project)
  try {
    const rows = await db.begin(
      'read only',
      (tx) => tx`
      select c.relname as name, c.relkind as kind
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')
      order by c.relname
      limit 200
    `
    )
    return toolResult(rows)
  } catch {
    return toolResult('Database metadata is temporarily unavailable.', true)
  } finally {
    await db.end()
  }
})
