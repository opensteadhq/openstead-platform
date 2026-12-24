import { HTTPException } from 'hono/http-exception'
import { MASKED_HEADER, drainConfigSchema, type DrainConfig } from './audit-drain-delivery.ts'
export function mergeDrainConfig(next: DrainConfig, previous: DrainConfig): DrainConfig {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(next.headers)) {
    if (value !== MASKED_HEADER) {
      headers[name] = value
      continue
    }
    const old = Object.entries(previous.headers).find(
      ([key]) => key.toLowerCase() === name.toLowerCase()
    )
    if (!old) throw new HTTPException(400, { message: 'Enter a value for the new custom header.' })
    if (next.url !== previous.url)
      throw new HTTPException(400, {
        message: 'Re-enter custom header credentials when changing the destination URL.',
      })
    headers[name] = old[1]
  }
  return drainConfigSchema.parse({ ...next, headers })
}
