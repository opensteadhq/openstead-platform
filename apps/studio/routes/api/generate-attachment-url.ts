import { createFileRoute } from '@tanstack/react-router'

import { createApiHandlers, type ApiHandlerContext } from '@/lib/api/apiWrapper'
import { API_URL } from '@/lib/constants'
async function handlePost({ request }: ApiHandlerContext) {
  const response = await fetch(`${API_URL}/support/attachment-urls`, {
    method: 'POST',
    headers: {
      Authorization: request.headers.get('authorization') ?? '',
      'Content-Type': 'application/json',
    },
    body: await request.text(),
    signal: AbortSignal.timeout(10000),
  })
  return new Response(response.body, {
    status: response.status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}
export const Route = createFileRoute('/api/generate-attachment-url')({
  server: { handlers: createApiHandlers({ POST: handlePost }, { withAuth: true }) },
})
