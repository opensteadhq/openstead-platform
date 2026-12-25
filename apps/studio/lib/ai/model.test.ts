import { openai } from '@ai-sdk/openai'
import { createNeon } from '@neondatabase/ai-sdk-provider'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as bedrockModule from './bedrock'
import { getModel } from './model'
import { LOGS_REWRITE_MODEL } from './model.utils'

vi.mock('@neondatabase/ai-sdk-provider', () => ({
  createNeon: vi.fn(() => vi.fn(() => 'neon-model')),
}))

vi.mock('@ai-sdk/openai', () => ({
  openai: vi.fn(() => 'openai-model'),
}))

vi.mock('./bedrock', async () => ({
  ...(await vi.importActual('./bedrock')),
  createRoutedBedrock: vi.fn(() => async (_modelId: string) => 'bedrock-model'),
  checkAwsCredentials: vi.fn(),
}))

describe('getModel', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('NEON_AI_GATEWAY_BASE_URL', '')
    vi.stubEnv('NEON_AI_GATEWAY_TOKEN', '')
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('returns bedrock model without systemProviderOptions', async () => {
    vi.mocked(bedrockModule.checkAwsCredentials).mockResolvedValue(true)
    vi.stubEnv('AWS_BEDROCK_ROLE_ARN', 'test')

    const { modelParams, error, systemProviderOptions } = await getModel({
      provider: 'bedrock',
      routingKey: 'test',
    })

    expect(modelParams?.model).toEqual('bedrock-model')
    expect(systemProviderOptions).toBeUndefined()
    expect(error).toBeUndefined()
  })

  it('returns error when bedrock credentials are not available', async () => {
    vi.mocked(bedrockModule.checkAwsCredentials).mockResolvedValue(false)

    const { error } = await getModel({ provider: 'bedrock', routingKey: 'test' })
    expect(error).toBeDefined()
  })

  it('returns Luna without an explicit reasoning effort', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-key')

    const { modelParams, systemProviderOptions } = await getModel({
      provider: 'openai',
      modelEntry: { id: 'gpt-6-luna' },
    })

    expect(modelParams?.model).toEqual('openai-model')
    expect(openai).toHaveBeenCalledWith('gpt-6-luna')
    expect(modelParams?.providerOptions?.openai?.reasoningEffort).toBeUndefined()
    expect(systemProviderOptions).toBeUndefined()
  })

  it('returns error when OPENAI_API_KEY is not available', async () => {
    vi.stubEnv('OPENAI_API_KEY', '')

    const { error } = await getModel({
      provider: 'openai',
      modelEntry: { id: 'gpt-6-luna' },
    })
    expect(error).toEqual(new Error('OPENAI_API_KEY not available'))
  })

  it('forwards the reasoning effort for logs rewrites', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'test-key')

    const { modelParams } = await getModel({ provider: 'openai', modelEntry: LOGS_REWRITE_MODEL })

    expect(modelParams?.providerOptions?.openai?.reasoningEffort).toBe(
      LOGS_REWRITE_MODEL.reasoningEffort
    )
  })
  it('routes configured Openstead AI through Neon without OpenAI options', async () => {
    vi.stubEnv('NEON_AI_GATEWAY_BASE_URL', 'https://gateway.example.test')
    vi.stubEnv('NEON_AI_GATEWAY_TOKEN', 'fixture-token')
    vi.stubEnv('OPENSTEAD_AI_MODEL', 'claude-sonnet-5-6')
    const result = await getModel({ provider: 'openai', modelEntry: LOGS_REWRITE_MODEL })
    expect(result.modelParams?.model).toBe('neon-model')
    expect(result.modelId).toBe('claude-sonnet-5-6')
    expect(result.modelParams?.providerOptions).toBeUndefined()
    expect(openai).not.toHaveBeenCalled()
    expect(createNeon).toHaveBeenCalledWith({
      baseURL: 'https://gateway.example.test',
      apiKey: 'fixture-token',
      fetch: expect.any(Function),
    })
  })
  it('fails closed for incomplete or insecure gateway configuration', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'fallback-must-not-run')
    vi.stubEnv('NEON_AI_GATEWAY_BASE_URL', 'http://gateway.example.test')
    vi.stubEnv('NEON_AI_GATEWAY_TOKEN', 'fixture-token')
    const result = await getModel({ provider: 'openai', modelEntry: LOGS_REWRITE_MODEL })
    expect(result.error).toBeDefined()
    expect(openai).not.toHaveBeenCalled()
    expect(createNeon).not.toHaveBeenCalled()
  })
})
