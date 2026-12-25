import { z } from 'zod'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'
import {
  publicSigningJwk,
  verificationKeys,
  type ProjectSigningKey,
} from '../src/project-signing-key-schema.ts'
import { verifyProjectAuthToken } from '../src/project-signing-token.ts'
import type { RuntimeSecrets } from '../src/project-runtime.ts'
test('previous signing keys verify only within the project issuer and revoked keys disappear from trust', async () => {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true })
  const private_jwk = z
    .record(z.string())
    .parse({ ...(await exportJWK(privateKey)), kid: 'test-key', alg: 'ES256' })
  const key: ProjectSigningKey = {
    id: 'test-key',
    private_jwk,
    algorithm: 'ES256',
    status: 'previously_used',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }
  const secret = { signingKeys: [key] } as RuntimeSecrets
  const token = await new SignJWT({ role: 'authenticated', sub: 'test-user' })
    .setProtectedHeader({ alg: 'ES256', kid: 'test-key' })
    .setIssuer('http://localhost:8083/project/aaaaaaaaaaaaaaaaaaaa/auth/v1')
    .setAudience('authenticated')
    .setExpirationTime('1m')
    .sign(privateKey)
  assert.equal(
    (await verifyProjectAuthToken(token, 'aaaaaaaaaaaaaaaaaaaa', secret)).sub,
    'test-user'
  )
  await assert.rejects(verifyProjectAuthToken(token, 'bbbbbbbbbbbbbbbbbbbb', secret))
  assert.ok(!('d' in publicSigningJwk(private_jwk)))
  assert.ok(!('d' in verificationKeys(secret)[0]))
  secret.signingKeys[0].status = 'revoked'
  await assert.rejects(verifyProjectAuthToken(token, 'aaaaaaaaaaaaaaaaaaaa', secret))
  assert.equal(verificationKeys(secret).length, 0)
})
