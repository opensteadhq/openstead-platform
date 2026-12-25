import { z } from 'zod'

const anthropicRequest = z
  .object({
    thinking: z.object({ block_binding: z.unknown().optional() }).passthrough().optional(),
  })
  .passthrough()

export const neonGatewayFetch: typeof fetch = (input, init) => {
  const url = new URL(
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  )
  if (url.pathname.endsWith('/anthropic/v1/messages') && typeof init?.body === 'string') {
    const parsed = anthropicRequest.safeParse(JSON.parse(init.body))
    // Neon rejects the SDK's automatic prefix-binding extension; retain the thinking mode.
    if (parsed.success && parsed.data.thinking?.block_binding !== undefined) {
      const { block_binding: _binding, ...thinking } = parsed.data.thinking
      return fetch(input, { ...init, body: JSON.stringify({ ...parsed.data, thinking }) })
    }
  }
  return fetch(input, init)
}
