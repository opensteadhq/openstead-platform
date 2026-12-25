import { Hono } from 'hono'
import { z } from 'zod'
import { authenticate, type Env } from './security.ts'
export const cliCompatibility = new Hono<Env>()
const record = z
  .object({
    id: z.union([z.string(), z.number()]),
    ref: z.string().optional(),
    organization_id: z.union([z.string(), z.number()]).optional(),
    inserted_at: z.string().optional(),
  })
  .passthrough()
function cliRecord(input: unknown, project: boolean) {
  const row = record.parse(input)
  return {
    ...row,
    id: project ? row.ref : String(row.id),
    ...(row.organization_id !== undefined ? { organization_id: String(row.organization_id) } : {}),
    ...(project ? { created_at: row.inserted_at } : {}),
  }
}
// Adapt discovery contracts without changing dashboard IDs or permission checks.
export function attachCliCompatibility(forward: (request: Request) => Promise<Response>) {
  for (const collection of ['projects', 'organizations']) {
    cliCompatibility.get('/v1/' + collection, authenticate, async (c) => {
      const url = new URL(c.req.url)
      url.pathname = '/platform/' + collection
      const headers = new Headers(c.req.raw.headers)
      headers.delete('Version')
      const response = await forward(new Request(url, { method: 'GET', headers }))
      if (!response.ok) return response
      const rows = z.array(z.unknown()).parse(await response.json())
      return c.json(rows.map((row) => cliRecord(row, collection === 'projects')))
    })
  }
  cliCompatibility.get('/v1/projects/:ref', authenticate, async (c) => {
    const ref = z
      .string()
      .regex(/^[a-f0-9]{20}$/)
      .parse(c.req.param('ref'))
    const url = new URL(c.req.url)
    url.pathname = '/platform/projects/' + ref
    const response = await forward(new Request(url, { method: 'GET', headers: c.req.raw.headers }))
    if (!response.ok) return response
    return c.json(cliRecord(await response.json(), true))
  })
  return cliCompatibility
}
