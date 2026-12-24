import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { test } from 'node:test'
import { decodeJwt, jwtVerify } from 'jose'
import {
  destinationConfig,
  mergeDestination,
  publicDestination,
  sealDestination,
  openDestination,
} from '../src/project-pipeline-config.ts'
import {
  bigQueryToken,
  snowflakeToken,
  validateWarehouse,
} from '../src/project-pipeline-destinations.ts'
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
const service = JSON.stringify({
  type: 'service_account',
  client_email: 'test@example-project.iam.gserviceaccount.com',
  private_key: pem,
})
const fixtures = [
  {
    big_query: {
      project_id: 'example-project',
      dataset_id: 'analytics',
      service_account_key: service,
    },
  },
  {
    snowflake: {
      account_id: 'EXAMPLE-ACCOUNT',
      user: 'etl',
      private_key: pem,
      database: 'DB',
      schema: 'PUBLIC',
    },
  },
  {
    ducklake: {
      catalog_url: 'postgres://user:private@db.example.com/db?sslmode=verify-full',
      data_path: 's3://example-bucket/data',
      s3_access_key_id: 'access',
      s3_secret_access_key: 'private',
    },
  },
]
test('every connector encrypts and strips secrets', () => {
  for (const value of fixtures) {
    const d = destinationConfig.parse(value)
    assert.deepEqual(openDestination(sealDestination(d)), d)
    const visible = JSON.stringify(publicDestination(d))
    assert(!visible.includes(pem))
    assert(!visible.includes('private'))
    assert(!visible.includes('service_account_key'))
  }
})
test('warehouse edits preserve secrets only for the same recipient', () => {
  const previous = destinationConfig.parse(fixtures[0])
  const same = mergeDestination(
    { big_query: { project_id: 'example-project', dataset_id: 'analytics' } },
    previous
  )
  assert('big_query' in same)
  assert.equal(same.big_query.service_account_key, service)
  const other = mergeDestination(
    { big_query: { project_id: 'other-project', dataset_id: 'analytics' } },
    previous
  )
  assert('big_query' in other)
  assert.equal(other.big_query.service_account_key, undefined)
  assert.throws(() => mergeDestination(destinationConfig.parse(fixtures[1]), previous))
})
test('Snowflake JWT signature, subject and fingerprint follow provider contract', async () => {
  const value = destinationConfig.parse(fixtures[1])
  assert('snowflake' in value)
  const token = await snowflakeToken(value.snowflake),
    { payload } = await jwtVerify(token, publicKey, { algorithms: ['RS256'] })
  assert.equal(payload.sub, 'EXAMPLE-ACCOUNT.ETL')
  assert(payload.iss?.startsWith('EXAMPLE-ACCOUNT.ETL.SHA256:'))
  assert(payload.exp! - payload.iat! <= 300)
})
test('BigQuery uses fixed token and dataset endpoints, ignoring credential-supplied endpoint fields', async () => {
  const saved = globalThis.fetch,
    calls: string[] = []
  globalThis.fetch = async (input, options) => {
    const url = String(input)
    calls.push(url)
    if (url === 'https://oauth2.googleapis.com/token') {
      const jwt = new URLSearchParams(String(options?.body)).get('assertion')!
      const { payload } = await jwtVerify(jwt, publicKey, { algorithms: ['RS256'] })
      assert.equal(payload.aud, 'https://oauth2.googleapis.com/token')
      return Response.json({ access_token: 'disposable-token' })
    }
    assert(url.startsWith('https://bigquery.googleapis.com/'))
    return Response.json({ id: 'dataset' })
  }
  try {
    await validateWarehouse(destinationConfig.parse(fixtures[0]))
    assert.equal(calls.length, 2)
  } finally {
    globalThis.fetch = saved
  }
})
test('DuckLake validation rejects unsafe catalogs and disabled TLS before connecting', async () => {
  await assert.rejects(() =>
    validateWarehouse({
      ducklake: {
        catalog_url: 'postgres://x:y@127.0.0.1/db',
        data_path: 's3://example-bucket/data',
      },
    })
  )
  assert(
    !destinationConfig.safeParse({
      snowflake: { ...fixtures[1].snowflake, account_id: 'attacker.example/path' },
    }).success
  )
})

test('DuckLake rejects catalog host overrides and endpoint paths before network access', async () => {
  await assert.rejects(
    () =>
      validateWarehouse({
        ducklake: {
          ...fixtures[2].ducklake,
          catalog_url: 'postgres://x:y@db.example.com/db?sslmode=verify-full&host=127.0.0.1',
        },
      }),
    /only support the sslmode/
  )
  await assert.rejects(
    () =>
      validateWarehouse({
        ducklake: {
          ...fixtures[2].ducklake,
          s3_endpoint: 'safe.example.com/private/path',
        },
      }),
    /endpoint hostname/
  )
})

test('DuckLake rejects contradictory repeated TLS settings before connecting', async () => {
  await assert.rejects(
    () =>
      validateWarehouse({
        ducklake: {
          ...fixtures[2].ducklake,
          catalog_url: 'postgres://x:y@db.example.com/db?sslmode=verify-full&sslmode=disable',
        },
      }),
    /only support the sslmode/
  )
})
