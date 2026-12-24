import assert from 'node:assert/strict'
import postgres from 'postgres'
import { readFile } from 'node:fs/promises'
import { sql } from '../src/database.ts'
import { openRuntimeSecrets } from '../src/project-runtime.ts'
import { runtimeApiKey } from '../src/project-gateway.ts'
const f = JSON.parse(await readFile(process.env.OPENSTEAD_ENGINE_TEST_FIXTURE!, 'utf8'))
const [p] = await sql`select * from openstead.projects where ref=${f.ref}`
assert.equal(p.name, 'F046-F050 Browser Storage')
assert.equal(p.ref, '300b3dcd0dc9ed1e7d7e')
const secret = openRuntimeSecrets(p.runtime_secrets)
const db = postgres({
  host: '127.0.0.1',
  port: p.db_port,
  username: 'postgres',
  password: secret.password,
  database: 'postgres',
  max: 1,
})
const session = await (
  await fetch('http://127.0.0.1:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: f.email, password: f.password }),
  })
).json()
const root = 'http://127.0.0.1:8083/platform/storage/' + p.ref
const r = await fetch(root + '/credentials', {
  method: 'POST',
  headers: { authorization: 'Bearer ' + session.access_token, 'content-type': 'application/json' },
  body: JSON.stringify({ description: 'f051-wrapper-check' }),
})
assert.ok(r.ok, await r.clone().text())
const keys = await r.json()
try {
  const [access] = await db`select vault.create_secret(${keys.access_key},'f051_access') as id`
  const [password] = await db`select vault.create_secret(${keys.secret_key},'f051_secret') as id`
  const [token] =
    await db`select vault.create_secret(${await runtimeApiKey(p.ref, 'service_role', secret.jwtSecret)},'f051_token') as id`
  const [a] =
    await db`select format('create server f051_analytics foreign data wrapper iceberg_wrapper options(vault_aws_access_key_id %L,vault_aws_secret_access_key %L,vault_token %L,warehouse %L,"s3.endpoint" %L,catalog_uri %L)',${access.id}::text,${password.id}::text,${token.id}::text,'f051-native-check',${`http://host.docker.internal:8083/project/${p.ref}/storage/v1/s3`}::text,${`http://host.docker.internal:8083/project/${p.ref}/storage/v1/iceberg`}::text) as q`
  await db.unsafe(a.q)
  await db`create schema f051_wrapper`
  await db`import foreign schema test_namespace from server f051_analytics into f051_wrapper`
  console.log('Analytics native foreign schema imported')
  console.log(await db`select count(*)::int as count from f051_wrapper.test_table`)
  const [v] =
    await db`select format('create server f052_vectors foreign data wrapper s3_vectors_wrapper options(vault_access_key_id %L,vault_secret_access_key %L,aws_region %L,endpoint_url %L)',${access.id}::text,${password.id}::text,'us-east-1',${`http://host.docker.internal:8083/project/${p.ref}/storage/v1/vector`}::text) as q`
  await db.unsafe(v.q)
  await db`create schema f052_wrapper`
  await db`import foreign schema "f052-native-check" from server f052_vectors into f052_wrapper`
  const vectors = await db`select key from f052_wrapper.test_index order by key`
  assert.ok(vectors.some((v) => v.key === 'one'))
  console.log('Native S3 Vectors FDW imported and read persisted vectors')
} finally {
  await db`drop schema if exists f051_wrapper cascade`
  await db`drop schema if exists f052_wrapper cascade`
  await db`drop server if exists f051_analytics cascade`
  await db`drop server if exists f052_vectors cascade`
  await db`delete from vault.secrets where name in ('f051_access','f051_secret','f051_token')`
  await fetch(root + '/credentials/' + keys.id, {
    method: 'DELETE',
    headers: { authorization: 'Bearer ' + session.access_token },
  })
  await db.end()
  await sql.end()
}
