import { afterEach, describe, expect, it, vi } from 'vitest'

import { neonGatewayFetch } from './neon-gateway-fetch'

afterEach(() => vi.unstubAllGlobals())
describe('Neon gateway transport compatibility', () => {
  it('removes only the unsupported Anthropic extension and preserves tools and authorization', async () => {
    const transport = vi.fn().mockResolvedValue(new Response('{}'))
    vi.stubGlobal('fetch', transport)
    const body = {
      model: 'claude-sonnet-5-6',
      thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
      messages: [{ role: 'user', content: 'synthetic' }],
      tools: [{ name: 'safe_test' }],
    }
    await neonGatewayFetch('https://gateway.example.test/anthropic/v1/messages', {
      method: 'POST',
      headers: { Authorization: 'Bearer fixture' },
      body: JSON.stringify(body),
    })
    const [, request] = transport.mock.calls[0]
    expect(request.headers).toEqual({ Authorization: 'Bearer fixture' })
    expect(JSON.parse(request.body)).toEqual({ ...body, thinking: { type: 'adaptive' } })
  })
  it('leaves other gateway protocols untouched', async () => {
    const transport = vi.fn().mockResolvedValue(new Response('{}'))
    vi.stubGlobal('fetch', transport)
    const request = { method: 'POST', body: '{"messages":[]}' }
    await neonGatewayFetch('https://gateway.example.test/v1/chat/completions', request)
    expect(transport).toHaveBeenCalledWith(
      'https://gateway.example.test/v1/chat/completions',
      request
    )
  })
})
