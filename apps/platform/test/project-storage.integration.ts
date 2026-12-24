import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { sql } from '../src/database.ts'
import { runtimeApiKey } from '../src/project-gateway.ts'
import postgres from 'postgres'
import { ensureProjectStorage } from '../src/project-storage-runtime.ts'
import { STORAGE_SOURCE, STORAGE_REVISION } from '../src/project-storage-source.ts'
import { docker, openRuntimeSecrets, type RuntimeProject } from '../src/project-runtime.ts'

const bucket = `native-checks-${Date.now().toString(36)}`
const fixture = JSON.parse(await readFile(process.env.OPENSTEAD_STORAGE_FIXTURE!, 'utf8'))
const [project] = await sql<
  RuntimeProject[]
>`select * from openstead.projects where ref=${fixture.ref}`
assert.equal(project.name, 'F046-F050 Browser Storage', 'Only use the disposable Storage fixture.')
const secrets = openRuntimeSecrets(project.runtime_secrets!)
const service = await runtimeApiKey(fixture.ref, 'service_role', secrets.jwtSecret)
const anon = await runtimeApiKey(fixture.ref, 'anon', secrets.jwtSecret)
const login = await (
  await fetch('http://localhost:9999/token?grant_type=password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: fixture.email, password: fixture.password }),
  })
).json()
assert.ok(login.access_token)
const base = 'http://localhost:8083',
  root = `/platform/storage/${fixture.ref}`,
  pub = `/project/${fixture.ref}/storage/v1`
async function management(path: string, method = 'GET', body?: unknown) {
  return fetch(base + root + path, {
    method,
    headers: { Authorization: `Bearer ${login.access_token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
async function native(
  path: string,
  method = 'GET',
  body?: string | Uint8Array,
  token = service,
  headers: Record<string, string> = {}
) {
  return fetch(base + pub + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...headers },
    body: body as BodyInit | undefined,
    redirect: 'manual',
  })
}
async function ok(response: Response) {
  const value = await response.text()
  assert.ok(response.ok, `${response.status}: ${value}`)
  return value ? JSON.parse(value) : null
}
after(async () => {
  await sql.end()
})

test('project runtime uses the pinned Openstead Storage fork', async () => {
  const [container] = JSON.parse(
    await docker(['inspect', `openstead-project-${fixture.ref}-storage`])
  )
  assert.equal(container.Config.Labels['org.opencontainers.image.source'], STORAGE_SOURCE)
  assert.equal(container.Config.Labels['org.opencontainers.image.revision'], STORAGE_REVISION)
  const response = await fetch(`http://127.0.0.1:${project.storage_admin_port}/version`)
  assert.equal(await response.text(), `openstead-${STORAGE_REVISION}`)
})

test('native buckets enforce privacy, limits, MIME and object access', async () => {
  await ok(
    await management('/buckets', 'POST', {
      id: bucket,
      public: false,
      versioning_status: 'ENABLED',
      file_size_limit: 1024,
      allowed_mime_types: ['text/plain', 'image/png'],
    })
  )
  assert.ok((await ok(await management('/buckets'))).some((b: { id: string }) => b.id === bucket))
  await ok(
    await native(`/object/${bucket}/a.txt`, 'POST', 'first', service, {
      'Content-Type': 'text/plain',
    })
  )
  assert.equal((await native(`/object/${bucket}/a.txt`, 'GET', undefined, anon)).ok, false)
  assert.equal(
    (
      await native(`/object/${bucket}/b.exe`, 'POST', 'bad', service, {
        'Content-Type': 'application/octet-stream',
      })
    ).ok,
    false
  )
  assert.equal(
    (
      await native(`/object/${bucket}/b.txt`, 'POST', 'x'.repeat(2048), service, {
        'Content-Type': 'text/plain',
      })
    ).ok,
    false
  )
  assert.equal(await (await native(`/object/${bucket}/a.txt`)).text(), 'first')
  const signed = await ok(
    await management(`/buckets/${bucket}/objects/sign`, 'POST', {
      path: 'a.txt',
      expiresIn: 60,
    })
  )
  assert.equal(await (await fetch(signed.signedUrl)).text(), 'first')
})

test('native versions survive overwrite and restore', async () => {
  await ok(
    await native(`/object/${bucket}/a.txt`, 'POST', 'second', service, {
      'Content-Type': 'text/plain',
      'x-upsert': 'true',
    })
  )
  const versions = await ok(
    await management(`/buckets/${bucket}/objects/list`, 'POST', {
      path: 'a.txt',
      options: { exactMatch: true, noncurrentVersions: 'include', deleteMarkers: 'include' },
    })
  )
  assert.equal(versions.length, 2)
  const old = versions.find((v: { archived_at: string | null }) => v.archived_at)
  assert.ok(old?.version)
  const signedOld = await ok(
    await management(`/buckets/${bucket}/objects/sign`, 'POST', {
      path: 'a.txt',
      expiresIn: 60,
      options: { versionId: old.version, download: true, downloadName: 'previous.txt' },
    })
  )
  const oldDownload = await fetch(signedOld.signedUrl)
  assert.equal(await oldDownload.text(), 'first')
  assert.match(oldDownload.headers.get('content-disposition') ?? '', /previous.txt/)

  await ok(
    await management(`/buckets/${bucket}/objects/move`, 'POST', {
      from: 'a.txt',
      to: 'a.txt',
      sourceVersionId: old.version,
    })
  )
  assert.equal(await (await native(`/object/${bucket}/a.txt`)).text(), 'first')
  const body = await ok(
    await management(`/buckets/${bucket}/objects/list-v2`, 'POST', {
      prefix: '',
      with_delimiter: true,
    })
  )
  assert.equal(body.objects.length, 1)
})

test('native archive creates recoverable delete markers', async () => {
  await ok(await management(`/buckets/${bucket}/objects`, 'DELETE', { paths: ['a.txt'] }))
  assert.equal((await native(`/object/${bucket}/a.txt`)).ok, false)
  const versions = await ok(
    await management(`/buckets/${bucket}/objects/list`, 'POST', {
      path: 'a.txt',
      options: { exactMatch: true, noncurrentVersions: 'include', deleteMarkers: 'include' },
    })
  )
  const marker = versions.find((v: { is_delete_marker: boolean }) => v.is_delete_marker)
  assert.ok(marker?.version)
  await ok(
    await management(`/buckets/${bucket}/objects`, 'DELETE', {
      paths: [{ path: 'a.txt', versionId: marker.version }],
    })
  )
  assert.equal((await native(`/object/${bucket}/a.txt`)).ok, true)
})

test('native lifecycle persists and removes retention rules', async () => {
  const rules = [
    {
      id: 'expire-old',
      status: 'Enabled',
      filter: { prefix: '' },
      noncurrent_version_expiration: { noncurrent_days: 1 },
    },
  ]
  await ok(await management(`/buckets/${bucket}/lifecycle`, 'PUT', { rules }))
  const policy = await ok(await management(`/buckets/${bucket}/lifecycle`))
  assert.equal(policy.rules[0].id, 'expire-old')
  await ok(await management(`/buckets/${bucket}/lifecycle`, 'DELETE'))
  assert.equal((await management(`/buckets/${bucket}/lifecycle`)).status, 404)
})

test('native S3 credential grants access and revocation rejects it', async () => {
  const { AwsClient } = await import('aws4fetch')
  const credential = await ok(
    await management('/credentials', 'POST', { description: 'Disposable integration check' })
  )
  assert.ok(credential.secret_key)
  const listing = await ok(await management('/credentials'))
  assert.ok(listing.data.some((v: { id: string }) => v.id === credential.id))
  assert.equal(
    listing.data.some((v: Record<string, unknown>) => 'secret_key' in v),
    false
  )
  const aws = new AwsClient({
    accessKeyId: credential.access_key,
    secretAccessKey: credential.secret_key,
    region: 'local',
    service: 's3',
  })
  const response = await aws.fetch(base + pub + `/s3/${bucket}`)
  assert.ok(response.ok, `${response.status}: ${await response.text()}`)
  const objectUrl = base + pub + `/s3/${bucket}/s3.txt`
  const uploaded = await aws.fetch(objectUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain', 'Content-Length': '11' },
    aws: { allHeaders: true },
    body: 'S3 verified',
  })
  assert.ok(uploaded.ok, await uploaded.text())
  assert.equal(await (await aws.fetch(objectUrl)).text(), 'S3 verified')
  const signed = await aws.sign(objectUrl, { aws: { signQuery: true } })
  assert.equal(await (await fetch(signed)).text(), 'S3 verified')
  const scoped = new AwsClient({
    accessKeyId: fixture.ref,
    secretAccessKey: fixture.ref,
    sessionToken: anon,
    region: 'local',
    service: 's3',
  })
  assert.equal((await scoped.fetch(objectUrl)).ok, false)
  const deleted = await aws.fetch(objectUrl, { method: 'DELETE' })
  assert.ok(deleted.ok, await deleted.text())
  await ok(await management(`/credentials/${credential.id}`, 'DELETE'))
  assert.equal((await aws.fetch(base + pub + `/s3/${bucket}`)).ok, false)
})

test('native resumable upload, folder move and copy preserve bytes', async () => {
  const metadata = {
    bucketName: bucket,
    objectName: 'folder/resumable.txt',
    contentType: 'text/plain',
    cacheControl: '60',
  }
  const created = await native('/upload/resumable', 'POST', undefined, service, {
    'Tus-Resumable': '1.0.0',
    'Upload-Length': '8',
    'Upload-Metadata': Object.entries(metadata)
      .map(([k, v]) => `${k} ${Buffer.from(v).toString('base64')}`)
      .join(','),
  })
  assert.equal(created.status, 201, await created.text())
  const location = created.headers.get('location')
  assert.ok(location)
  assert.ok(location.startsWith(base + pub + '/upload/resumable/'), location)
  const patch = await fetch(location, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${service}`,
      'Tus-Resumable': '1.0.0',
      'Upload-Offset': '0',
      'Content-Type': 'application/offset+octet-stream',
    },
    body: 'resumed!',
  })
  assert.equal(patch.status, 204, await patch.text())
  assert.equal(patch.headers.get('upload-offset'), '8')
  await ok(
    await management(`/buckets/${bucket}/objects/copy`, 'POST', {
      from: 'folder/resumable.txt',
      to: 'folder/copy.txt',
    })
  )
  await ok(
    await management(`/buckets/${bucket}/objects/move`, 'POST', {
      from: 'folder/copy.txt',
      to: 'folder/moved.txt',
    })
  )
  assert.equal(await (await native(`/object/${bucket}/folder/moved.txt`)).text(), 'resumed!')
})

async function deleteFixtureKey(kid: string) {
  await ok(await management(`/jwks/${kid}`, 'PUT', { active: false }))
  const [p] = await sql<RuntimeProject[]>`select * from openstead.projects where ref=${fixture.ref}`
  const response = await fetch(
    `http://127.0.0.1:${p.storage_admin_port}/tenants/${p.ref}/jwks/${kid}`,
    { method: 'DELETE', headers: { apikey: secrets.adminPassword } }
  )
  assert.equal(response.status, 204, await response.text())
}

test('native URL signing key rotation and revocation', async () => {
  const initial = await ok(await management('/jwks'))
  const original = initial.data.find(
    (v: { kind: string; active: boolean }) => v.kind === 'storage-url-signing-key' && v.active
  )
  assert.ok(original?.kid)
  for (const key of initial.data) {
    if (key.kind === 'storage-url-standby-key') await deleteFixtureKey(key.kid)
  }
  const created: string[] = []
  try {
    const key = await ok(await management('/jwks/url-signing/standby', 'POST', { type: 'ES256' }))
    created.push(key.kid)
    assert.ok(key.kid)
    const listed = await ok(await management('/jwks'))
    assert.ok(listed.data.some((v: { kid: string }) => v.kid === key.kid))
    await ok(await management(`/jwks/url-signing/standby/${key.kid}/swap`, 'POST', {}))
    const signed = await ok(
      await management(`/buckets/${bucket}/objects/sign`, 'POST', { path: 'a.txt', expiresIn: 60 })
    )
    assert.equal((await fetch(signed.signedUrl)).ok, true)
    const next = await ok(await management('/jwks/url-signing/standby', 'POST', { type: 'ES256' }))
    created.push(next.kid)
    await ok(await management(`/jwks/url-signing/standby/${next.kid}/swap`, 'POST', {}))
    await ok(await management(`/jwks/${key.kid}`, 'PUT', { active: false }))
    assert.equal((await fetch(signed.signedUrl)).ok, false)
  } finally {
    const state = await ok(await management('/jwks'))
    if (
      !state.data.some(
        (v: { kid: string; kind: string }) =>
          v.kid === original.kid && v.kind === 'storage-url-signing-key'
      )
    )
      await ok(await management(`/jwks/url-signing/standby/${original.kid}/swap`, 'POST', {}))
    for (const kid of created) await deleteFixtureKey(kid)
  }
})

test('native image transformation and cache validators', async () => {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9sAAAAASUVORK5CYII=',
    'base64'
  )
  await ok(
    await native(`/object/${bucket}/pixel.png`, 'POST', png, service, {
      'Content-Type': 'image/png',
      'Cache-Control': 'max-age=60',
    })
  )
  const response = await native(
    `/render/image/authenticated/${bucket}/pixel.png?width=32&height=32&resize=fill`
  )
  assert.ok(response.ok, `${response.status}: ${await response.clone().text()}`)
  assert.match(response.headers.get('content-type') ?? '', /^image\//)
  assert.ok((await response.arrayBuffer()).byteLength > 0)
  assert.ok(response.headers.get('cache-control'))
})

test('flat archive listing includes retained objects without a prefix', async () => {
  await ok(await management(`/buckets/${bucket}/objects`, 'DELETE', { paths: ['a.txt'] }))
  const listing = await ok(
    await management(`/buckets/${bucket}/objects/list-v2`, 'POST', {
      with_delimiter: false,
      noncurrentVersions: 'include',
      deleteMarkers: 'include',
      limit: 1000,
    })
  )
  assert.ok(
    listing.objects.some(
      (v: { name: string; is_delete_marker: boolean }) => v.name === 'a.txt' && v.is_delete_marker
    )
  )
})

test('browser TUS preflight permits all original upload headers', async () => {
  const response = await fetch(base + pub + '/upload/resumable', {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://localhost:8082',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers':
        'apikey,x-source,x-upsert,tus-resumable,upload-length,upload-metadata',
    },
  })
  assert.equal(response.status, 204)
  for (const header of [
    'apikey',
    'x-source',
    'x-upsert',
    'tus-resumable',
    'upload-length',
    'upload-metadata',
  ])
    assert.ok(response.headers.get('access-control-allow-headers')?.includes(header))
})

test('Storage usage counts actual response bytes and transformations', async () => {
  const [metrics] =
    await sql`select sum(egress_bytes)::float8 as bytes,sum(requests)::int as requests,sum(transformations)::int as transformations from openstead.project_storage_metrics where project_ref=${fixture.ref}`
  assert.ok(metrics.bytes > 0)
  assert.ok(metrics.requests > 0)
  assert.ok(metrics.transformations > 0)
  const health = await fetch(base + `/v1/projects/${fixture.ref}/health`, {
    headers: { Authorization: `Bearer ${login.access_token}` },
  })
  const services = await ok(health)
  assert.equal(services.find((s: { name: string }) => s.name === 'storage').healthy, true)
})

test('Storage replacement retains object files and S3 credentials', async () => {
  const { AwsClient } = await import('aws4fetch')
  const credential = await ok(
    await management('/credentials', 'POST', { description: 'Disposable persistence check' })
  )
  try {
    const [current] = await sql<
      RuntimeProject[]
    >`select * from openstead.projects where ref=${fixture.ref}`
    await ensureProjectStorage(current)
    const aws = new AwsClient({
      accessKeyId: credential.access_key,
      secretAccessKey: credential.secret_key,
      region: 'local',
      service: 's3',
    })
    const response = await aws.fetch(base + pub + '/s3/' + bucket)
    assert.ok(response.ok, await response.text())
    assert.equal(await (await native(`/object/${bucket}/folder/moved.txt`)).text(), 'resumed!')
  } finally {
    await ok(await management(`/credentials/${credential.id}`, 'DELETE'))
  }
})

test('native lifecycle worker expires eligible retained versions', { timeout: 95000 }, async () => {
  const db = postgres({
    host: '127.0.0.1',
    port: project.db_port!,
    username: 'openstead_admin',
    password: secrets.adminPassword,
    database: 'postgres',
    max: 1,
  })
  try {
    const versions =
      await db`update storage.objects set archived_at=archived_at-interval '3 days' where bucket_id=${bucket} and name='a.txt' and archived_at is not null and not is_delete_marker returning version`
    assert.ok(versions.length > 0)
    await ok(
      await management(`/buckets/${bucket}/lifecycle`, 'PUT', {
        rules: [
          {
            id: 'expire-aged',
            status: 'Enabled',
            filter: { prefix: '' },
            noncurrent_version_expiration: { noncurrent_days: 1 },
          },
        ],
      })
    )
    const [p] = await sql<
      RuntimeProject[]
    >`select * from openstead.projects where ref=${fixture.ref}`
    const wake = await fetch(
      `http://127.0.0.1:${p.storage_admin_port}/tenants/${p.ref}/lifecycle/run`,
      { method: 'POST', headers: { apikey: secrets.adminPassword } }
    )
    assert.equal(wake.status, 202, await wake.text())
    let remaining = versions.length
    for (let i = 0; i < 85 && remaining; i++) {
      const [row] =
        await db`select count(*)::int as count from storage.objects where bucket_id=${bucket} and version in ${db(versions.map((v) => v.version))}`
      remaining = row.count
      if (remaining) await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    assert.equal(remaining, 0, 'Native lifecycle scheduler must expire the aged versions.')
  } finally {
    await db.end()
  }
})

test('project SQL owners can manage Storage RLS without exposing other objects', async () => {
  const policy = 'storage_native_read_' + Date.now().toString(36)
  const owner = postgres({
    host: '127.0.0.1',
    port: project.db_port!,
    username: 'postgres',
    password: secrets.password,
    database: 'postgres',
    max: 1,
  })
  await ok(
    await native(`/object/${bucket}/visible.txt`, 'POST', 'policy-visible', service, {
      'Content-Type': 'text/plain',
    })
  )
  assert.equal((await native(`/object/${bucket}/visible.txt`, 'GET', undefined, anon)).ok, false)
  try {
    const [statement] =
      await owner`select format('create policy %I on storage.objects for select to anon using(bucket_id=%L and name=''visible.txt'')',${policy}::text,${bucket}::text) as sql`
    await owner.unsafe(statement.sql)
    assert.equal(
      await (await native(`/object/${bucket}/visible.txt`, 'GET', undefined, anon)).text(),
      'policy-visible'
    )
    assert.equal(
      (await native(`/object/${bucket}/folder/moved.txt`, 'GET', undefined, anon)).ok,
      false
    )
  } finally {
    await owner`drop policy if exists ${owner(policy)} on storage.objects`
    await owner.end()
  }
})
