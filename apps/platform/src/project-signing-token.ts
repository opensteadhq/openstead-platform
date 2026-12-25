import { publicProjectUrl } from './production-network.ts'
import { createLocalJWKSet, jwtVerify } from 'jose'
import { verificationKeys } from './project-signing-key-schema.ts'
import type { RuntimeSecrets } from './project-runtime.ts'
export async function verifyProjectAuthToken(token: string, ref: string, secrets: RuntimeSecrets) {
  const { payload } = await jwtVerify(
    token,
    createLocalJWKSet({ keys: verificationKeys(secrets) }),
    {
      algorithms: ['RS256', 'ES256', 'EdDSA'],
      issuer: publicProjectUrl(ref, 'auth'),
      audience: 'authenticated',
      requiredClaims: ['sub', 'exp'],
    }
  )
  if (payload.role !== 'authenticated') throw Error('Invalid application role')
  return payload
}
