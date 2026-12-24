import { z } from 'zod'
export const signingKeySchema = z.object({
  id: z.string(),
  algorithm: z.enum(['RS256', 'ES256', 'EdDSA']),
  status: z.enum(['in_use', 'previously_used', 'revoked', 'standby']),
  private_jwk: z.record(z.string()),
  created_at: z.string(),
  updated_at: z.string(),
})
export type ProjectSigningKey = z.infer<typeof signingKeySchema>
export function publicSigningJwk(key: Record<string, string>) {
  const { d, p, q, dp, dq, qi, oth, k, ...publicKey } = key
  return publicKey
}
export function verificationKeys(secret: {
  authSigningKey?: Record<string, string>
  signingKeys?: ProjectSigningKey[]
}) {
  if (secret.signingKeys?.length)
    return secret.signingKeys
      .filter((k) => k.status !== 'revoked')
      .map((k) => publicSigningJwk(k.private_jwk))
  return secret.authSigningKey ? [publicSigningJwk(secret.authSigningKey)] : []
}
