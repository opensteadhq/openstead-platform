import { openai } from '@ai-sdk/openai'
import { createNeon } from '@neondatabase/ai-sdk-provider'
import { LanguageModel } from 'ai'
import { z } from 'zod'

import { checkAwsCredentials, createRoutedBedrock } from './bedrock'
import {
  BedrockModel,
  getDefaultModelForProvider,
  Model,
  OpenAIModelEntry,
  OpenAIModelId,
  ProviderModelConfig,
  PROVIDERS,
} from './model.utils'
import { neonGatewayFetch } from './neon-gateway-fetch'

type ProviderOptions = Record<string, any>
type SystemProviderOptions = Record<string, any>

type ModelSuccess = {
  /** Spread directly into AI SDK calls: `streamText({ ...modelParams, ... })` */
  modelParams: { model: LanguageModel; providerOptions?: ProviderOptions }
  modelId?: string
  systemProviderOptions?: SystemProviderOptions
  error?: never
}

export type ModelError = {
  modelParams?: never
  modelId?: never
  systemProviderOptions?: never
  error: Error
}

type ModelResponse = ModelSuccess | ModelError

export type GetModelParams =
  | {
      provider: 'openai'
      /** Use `DEFAULT_COMPLETION_MODEL` for latency-sensitive completions. */
      modelEntry: OpenAIModelEntry
    }
  | {
      provider: 'bedrock'
      /** Used for consistent hashing across Bedrock regions. */
      routingKey: string
    }

/**
 * Retrieves a LanguageModel from a specific provider and model entry.
 * Returns systemProviderOptions that callers can attach to the system message.
 */
export async function getModel(params: GetModelParams): Promise<ModelResponse> {
  const { provider } = params

  if (
    provider === 'openai' &&
    (process.env.NEON_AI_GATEWAY_BASE_URL || process.env.NEON_AI_GATEWAY_TOKEN)
  ) {
    const gateway = z
      .object({
        baseURL: z
          .string()
          .url()
          .refine((value) => {
            const url = new URL(value)
            return (
              url.protocol === 'https:' &&
              !url.username &&
              !url.password &&
              !url.search &&
              !url.hash &&
              (url.pathname === '/' || url.pathname === '')
            )
          }),
        apiKey: z.string().min(1),
        modelId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/),
      })
      .safeParse({
        baseURL: process.env.NEON_AI_GATEWAY_BASE_URL,
        apiKey: process.env.NEON_AI_GATEWAY_TOKEN,
        modelId: process.env.OPENSTEAD_AI_MODEL || 'claude-sonnet-5-6',
      })
    if (!gateway.success)
      return {
        error: new Error(
          'AI gateway configuration is incomplete. Ask your organization owner to finish AI setup.'
        ),
      }
    const { baseURL, apiKey, modelId } = gateway.data
    return {
      modelParams: { model: createNeon({ baseURL, apiKey, fetch: neonGatewayFetch })(modelId) },
      modelId,
    }
  }

  const providerRegistry = PROVIDERS[provider]
  if (!providerRegistry) {
    return { error: new Error(`Unknown provider: ${provider}`) }
  }

  const models = providerRegistry.models as Record<Model, ProviderModelConfig>
  const modelEntry = params.provider === 'openai' ? params.modelEntry : undefined

  const useDefault = !modelEntry?.id || !models[modelEntry.id]

  const chosenModelId = useDefault ? getDefaultModelForProvider(provider) : modelEntry?.id

  if (provider === 'bedrock') {
    const hasAwsCredentials = await checkAwsCredentials()
    const hasAwsBedrockRoleArn = !!process.env.AWS_BEDROCK_ROLE_ARN
    if (!hasAwsBedrockRoleArn || !hasAwsCredentials) {
      return { error: new Error('AWS Bedrock credentials not available') }
    }
    const bedrock = createRoutedBedrock(params.routingKey)
    const model = await bedrock(chosenModelId as BedrockModel)
    const systemProviderOptions = (
      providerRegistry.models as Record<BedrockModel, ProviderModelConfig>
    )[chosenModelId as BedrockModel]?.systemProviderOptions
    return { modelParams: { model }, systemProviderOptions }
  }

  if (provider === 'openai') {
    if (!process.env.OPENAI_API_KEY) {
      return { error: new Error('OPENAI_API_KEY not available') }
    }
    const baseProviderOptions = providerRegistry.providerOptions?.openai ?? {}
    const openaiProviderOptions = modelEntry?.reasoningEffort
      ? { ...baseProviderOptions, reasoningEffort: modelEntry.reasoningEffort }
      : baseProviderOptions
    return {
      modelParams: {
        model: openai(chosenModelId as OpenAIModelId),
        providerOptions: { openai: openaiProviderOptions },
      },
      systemProviderOptions: models[chosenModelId as OpenAIModelId]?.systemProviderOptions,
    }
  }

  return { error: new Error(`Unsupported provider: ${provider}`) }
}
