import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  managedSmtpEnvironment,
  projectServiceProviders,
  r2StorageEnvironment,
} from '../src/project-service-providers.ts'
import { serviceEgressConfig } from '../src/project-service-egress.ts'
import { r2ListedKeys } from '../src/project-r2.ts'

const env = {
  OPENSTEAD_PROJECT_SMTP_HOST: 'smtp.resend.com',
  OPENSTEAD_PROJECT_SMTP_PORT: '587',
  OPENSTEAD_PROJECT_SMTP_USER: 'resend',
  OPENSTEAD_PROJECT_SMTP_PASSWORD: 'test-secret',
  OPENSTEAD_PROJECT_SMTP_FROM: 'accounts@example.com',
  OPENSTEAD_R2_ENDPOINT: 'https://' + 'a'.repeat(32) + '.r2.cloudflarestorage.com',
  OPENSTEAD_R2_BUCKET: 'test-private-bucket',
  OPENSTEAD_R2_ACCESS_KEY_ID: 'test-access-key',
  OPENSTEAD_R2_SECRET_ACCESS_KEY: 'test-secret-key',
}

test('managed SMTP supplies Resend defaults without overwriting custom SMTP', () => {
  assert.equal(managedSmtpEnvironment('', env).GOTRUE_SMTP_HOST, 'smtp.resend.com')
  assert.equal(managedSmtpEnvironment('', env).GOTRUE_SMTP_ADMIN_EMAIL, 'accounts@example.com')
  assert.deepEqual(managedSmtpEnvironment('custom.example.com', env), {})
})

test('R2 overrides local analytics S3 settings for the primary object backend', () => {
  const result = r2StorageEnvironment(env)
  assert.equal(result.STORAGE_BACKEND, 's3')
  assert.equal(result.STORAGE_S3_REGION, 'auto')
  assert.equal(result.GLOBAL_S3_BUCKET, 'test-private-bucket')
  assert.equal(result.AWS_EC2_METADATA_DISABLED, 'true')
})

test('provider configuration rejects arbitrary or unencrypted destinations and missing credentials', () => {
  for (const endpoint of [
    'http://169.254.169.254',
    'https://example.com',
    env.OPENSTEAD_R2_ENDPOINT + '/path',
  ])
    assert.throws(() => projectServiceProviders({ ...env, OPENSTEAD_R2_ENDPOINT: endpoint }))
  assert.throws(() =>
    projectServiceProviders({ ...env, OPENSTEAD_R2_SECRET_ACCESS_KEY: undefined })
  )
  assert.throws(() =>
    projectServiceProviders({ ...env, OPENSTEAD_PROJECT_SMTP_HOST: 'other.example.com' })
  )
})

test('egress routes only fixed destinations and rejects unknown TLS names', () => {
  const config = serviceEgressConfig(
    'api.example.com',
    'a'.repeat(32) + '.r2.cloudflarestorage.com',
    'smtp.resend.com'
  )
  assert.ok(config.includes('default_backend denied'))
  assert.ok(config.includes('tcp-request content reject'))
  assert.ok(config.includes('server resend smtp.resend.com:587'))
  assert.ok(!config.includes('set-dst'))
  assert.throws(() => serviceEgressConfig('api.example.com\nbackend injected'))
})

test('R2 cleanup decodes keys and refuses another project namespace', () => {
  const ref = 'a'.repeat(20)
  assert.deepEqual(
    r2ListedKeys(
      '<ListBucketResult><Contents><Key>' +
        ref +
        '%2Fbucket%2Fa%26b.txt</Key></Contents></ListBucketResult>',
      ref
    ),
    [ref + '/bucket/a&b.txt']
  )
  assert.throws(() =>
    r2ListedKeys(
      '<ListBucketResult><Key>' + 'b'.repeat(20) + '%2Fother</Key></ListBucketResult>',
      ref
    )
  )
  assert.throws(() => r2ListedKeys('<Error>Denied</Error>', ref))
})

test('managed mail enforces its shared-provider ceiling and preserves tighter customer limits', () => {
  const raised = managedSmtpEnvironment('', env, { rate: 1000, frequency: 0 })
  assert.equal(raised.GOTRUE_RATE_LIMIT_EMAIL_SENT, '30')
  assert.equal(raised.GOTRUE_SMTP_MAX_FREQUENCY, '60s')
  assert.equal(
    managedSmtpEnvironment('', env, { rate: 5, frequency: 120 }).GOTRUE_RATE_LIMIT_EMAIL_SENT,
    '5'
  )
})
