import { post } from '@/data/fetchers'

export async function createCliLoginSession(
  sessionId: string,
  publicKey: string,
  tokenName: string | undefined,
  approval: { organization: string; permissions: string[] }
): Promise<{ nonce: string }> {
  if (!sessionId) {
    throw new Error('sessionId is required')
  }

  const { data, error } = await post(`/platform/cli/login`, {
    body: {
      session_id: sessionId,
      public_key: publicKey,
      token_name: tokenName,
      ...approval,
    },
  })

  if (error) throw error

  return data
}
