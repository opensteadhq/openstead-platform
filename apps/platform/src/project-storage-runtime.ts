import { r2StorageEnvironment } from './project-service-providers.ts'
import { ensureProjectServiceEgress } from './project-service-egress.ts'
import { verificationKeys } from './project-signing-key-schema.ts'
import { ensureAdvancedStorage } from './project-storage-advanced-runtime.ts'
import { STORAGE_IMAGE, validateStorageImage } from './project-storage-source.ts'
import { ensureStorageControl } from './project-storage-control.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import postgres from 'postgres'
import { z } from 'zod'
import { sql } from './database.ts'
import { docker, openRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'
import { runtimeApiKey } from './project-gateway.ts'

export const IMGPROXY_IMAGE = 'ghcr.io/imgproxy/imgproxy:v4.0.25'

export async function ensureProjectStorage(project: RuntimeProject) {
  const ref = z
    .string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(project.ref)
  if (!project.runtime_secrets || !project.db_port) throw Error('Project database is unavailable.')
  let imageId: string
  try {
    imageId = validateStorageImage(JSON.parse(await docker(['image', 'inspect', STORAGE_IMAGE])))
  } catch {
    throw Error(
      'Build the pinned Openstead Storage fork with scripts/build-storage.ts before provisioning.'
    )
  }
  await ensureProjectServiceEgress(ref)
  const secrets = openRuntimeSecrets(project.runtime_secrets)
  const base = `openstead-project-${ref}`
  const db = postgres({
    host: '127.0.0.1',
    port: project.db_port,
    username: 'openstead_admin',
    password: secrets.adminPassword,
    database: 'postgres',
    max: 1,
    connect_timeout: 5,
  })
  try {
    await db.begin(async (tx) => {
      const [role] = await tx`select 1 from pg_roles where rolname='supabase_storage_admin'`
      if (!role)
        await tx`create role supabase_storage_admin login nosuperuser nocreatedb nocreaterole noinherit bypassrls`
      const [alter] =
        await tx`select format('alter role supabase_storage_admin password %L',${secrets.adminPassword}::text) as statement`
      await tx.unsafe(alter.statement)
      await tx`grant connect,create on database postgres to supabase_storage_admin`
      await tx`grant anon,authenticated,service_role to supabase_storage_admin`
      await tx`grant supabase_storage_admin to postgres with inherit true,set false`
      await tx`create schema if not exists storage authorization supabase_storage_admin`
      await tx`grant usage on schema storage to anon,authenticated,service_role,postgres`
      await tx`alter default privileges for role supabase_storage_admin in schema storage grant all on tables to anon,authenticated,service_role,postgres`
      await tx`alter default privileges for role supabase_storage_admin in schema storage grant all on sequences to anon,authenticated,service_role,postgres`
      await tx`alter default privileges for role supabase_storage_admin in schema storage grant execute on functions to anon,authenticated,service_role,postgres`
      await tx`grant all on all tables in schema storage to anon,authenticated,service_role,postgres`
      await tx`create schema if not exists pgboss authorization supabase_storage_admin`
      await tx`grant usage on schema public,auth to supabase_storage_admin`
      await tx`create extension if not exists pgcrypto`
      await tx`alter role supabase_storage_admin set search_path to storage,public,extensions`
    })
  } finally {
    await db.end()
  }
  const names = (await docker(['ps', '-a', '--format', '{{.Names}}'])).split('\n')
  const temp = await mkdtemp(join(tmpdir(), 'openstead-storage-'))
  const storage = `${base}-storage`,
    image = `${base}-imgproxy`,
    previous = `${storage}-previous`
  const volume = `${base}-storage-data`
  let moved = false
  try {
    const controlUrl = await ensureStorageControl(base, secrets.adminPassword, temp, names)
    await docker(['volume', 'create', volume])
    if (!names.includes(image))
      await docker([
        'run',
        '-d',
        '--name',
        image,
        '--label',
        `openstead.project=${ref}`,
        '--network',
        base,
        '--restart',
        'unless-stopped',
        '--memory',
        '256m',
        '--cpus',
        '0.25',
        '--pids-limit',
        '128',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--log-opt',
        'max-size=10m',
        '--log-opt',
        'max-file=3',
        '-v',
        `${volume}:/var/lib/storage:ro`,
        '-e',
        'IMGPROXY_BIND=:5001',
        '-e',
        'IMGPROXY_LOCAL_FILESYSTEM_ROOT=/',
        '-e',
        'IMGPROXY_MAX_SRC_RESOLUTION=16.8',
        '-e',
        'IMGPROXY_MAX_SRC_FILE_SIZE=52428800',
        IMGPROXY_IMAGE,
      ])
    else await docker(['start', image])
    const databaseUrl = `postgres://supabase_storage_admin:${encodeURIComponent(secrets.adminPassword)}@${base}-db:5432/postgres`
    const env: Record<string, string> = {
      REQUEST_X_FORWARDED_HOST_REGEXP: '^([a-f0-9]{20})$',
      MULTI_TENANT: 'true',
      DATABASE_MULTITENANT_URL: controlUrl,
      DATABASE_MULTITENANT_MAX_CONNECTIONS: '2',
      SERVER_ADMIN_API_KEYS: secrets.adminPassword,
      AUTH_ENCRYPTION_KEY: secrets.jwtSecret,
      S3_PROTOCOL_PREFIX: `/project/${ref}/storage/v1`,
      SERVER_HOST: '0.0.0.0',
      SERVER_PORT: '5000',
      TENANT_ID: ref,
      REGION: project.region,
      ANON_KEY: await runtimeApiKey(ref, 'anon', secrets.jwtSecret),
      SERVICE_KEY: await runtimeApiKey(ref, 'service_role', secrets.jwtSecret),
      AUTH_JWT_SECRET: secrets.jwtSecret,
      DATABASE_URL: databaseUrl,
      DATABASE_POOL_URL: databaseUrl,
      DATABASE_MAX_CONNECTIONS: '5',
      DB_INSTALL_ROLES: 'false',
      STORAGE_BACKEND: 'file',
      GLOBAL_S3_BUCKET: ref,
      FILE_STORAGE_BACKEND_PATH: '/var/lib/storage',
      FILE_SIZE_LIMIT: '52428800',
      ENABLE_IMAGE_TRANSFORMATION: 'true',
      IMGPROXY_URL: `http://${image}:5001`,
      STORAGE_VERSIONING_ENABLED: 'true',
      PG_QUEUE_ENABLE: 'true',
      QUEUE_ADAPTER: 'pgboss',
      PG_QUEUE_CONNECTION_URL: controlUrl,
      RESPONSE_ACTIVE_CONTENT_SANDBOX_ENABLED: 'true',
      REQUEST_ALLOW_X_FORWARDED_PATH: 'true',
      S3_PROTOCOL_NON_CANONICAL_HOST_HEADER: 'x-openstead-signing-host',
    }
    if (project.storage_advanced)
      Object.assign(env, await ensureAdvancedStorage(project, temp, names))
    Object.assign(env, r2StorageEnvironment())
    if (verificationKeys(secrets).length) {
      env.JWT_JWKS = JSON.stringify({
        keys: [
          ...verificationKeys(secrets),
          {
            kty: 'oct',
            k: Buffer.from(secrets.jwtSecret).toString('base64url'),
            alg: 'HS256',
            kid: 'legacy',
          },
        ],
      })
    }
    await writeFile(
      join(temp, 'storage.env'),
      Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n') + '\n',
      { mode: 0o600 }
    )
    if (names.includes(previous))
      throw Error('Resolve the interrupted Storage replacement before retrying.')
    if (names.includes(storage)) {
      await docker(['rename', storage, previous])
      moved = true
    }
    await docker([
      'run',
      '-d',
      '--name',
      storage,
      '--label',
      `openstead.project=${ref}`,
      '--network',
      base,
      '--restart',
      'unless-stopped',
      '--memory',
      '384m',
      '--cpus',
      '0.5',
      '--pids-limit',
      '128',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--log-opt',
      'max-size=10m',
      '--log-opt',
      'max-file=3',
      '--env-file',
      join(temp, 'storage.env'),
      '-v',
      `${volume}:/var/lib/storage`,
      '-p',
      '127.0.0.1::5000',
      '-p',
      '127.0.0.1::5001',
      imageId,
    ])
    const port = z.coerce
      .number()
      .int()
      .min(1024)
      .max(65535)
      .parse((await docker(['port', storage, '5000/tcp'])).split(':').at(-1))
    let healthy = false
    for (let i = 0; i < 100 && !healthy; i++) {
      try {
        healthy = (
          await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(1000) })
        ).ok
      } catch {}
      if (!healthy) await new Promise((r) => setTimeout(r, 300))
    }
    if (!healthy) throw Error('Storage did not become healthy. Previous configuration retained.')
    const adminPort = Number((await docker(['port', storage, '5001/tcp'])).split(':').at(-1))
    const adminHeaders = { 'Content-Type': 'application/json', apikey: secrets.adminPassword }
    const existing = await fetch(`http://127.0.0.1:${adminPort}/tenants/${ref}`, {
      headers: adminHeaders,
      signal: AbortSignal.timeout(5000),
    })
    if (!existing.ok) {
      const tenant = await fetch(`http://127.0.0.1:${adminPort}/tenants/${ref}`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          jwks: env.JWT_JWKS ? JSON.parse(env.JWT_JWKS) : null,
          anonKey: env.ANON_KEY,
          serviceKey: env.SERVICE_KEY,
          jwtSecret: secrets.jwtSecret,
          databaseUrl,
          maxConnections: 5,
          fileSizeLimit: 52428800,
          features: {
            imageTransformation: { enabled: true },
            s3Protocol: { enabled: true },
            objectVersioning: { enabled: true },
            ...(project.storage_advanced
              ? {
                  icebergCatalog: {
                    enabled: true,
                    maxCatalogs: 5,
                    maxNamespaces: 10,
                    maxTables: 20,
                  },
                  vectorBuckets: {
                    enabled: env.VECTOR_ENABLED === 'true',
                    maxBuckets: 5,
                    maxIndexes: 10,
                  },
                }
              : {}),
          },
        }),
        signal: AbortSignal.timeout(30000),
      })
      if (!tenant.ok)
        throw Error(
          'Storage tenant initialization failed: ' + tenant.status + ' ' + (await tenant.text())
        )
    }
    if (existing.ok && (env.JWT_JWKS || project.storage_advanced)) {
      const update = await fetch(`http://127.0.0.1:${adminPort}/tenants/${ref}`, {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({
          ...(env.JWT_JWKS ? { jwks: JSON.parse(env.JWT_JWKS) } : {}),
          ...(project.storage_advanced
            ? {
                features: {
                  icebergCatalog: {
                    enabled: true,
                    maxCatalogs: 5,
                    maxNamespaces: 10,
                    maxTables: 20,
                  },
                  vectorBuckets: {
                    enabled: env.VECTOR_ENABLED === 'true',
                    maxBuckets: 5,
                    maxIndexes: 10,
                  },
                },
              }
            : {}),
        }),
        signal: AbortSignal.timeout(15000),
      })
      if (!update.ok) throw Error('Storage signing trust could not be refreshed.')
    }
    const ready = await fetch(`http://127.0.0.1:${port}/bucket`, {
      headers: { Authorization: `Bearer ${env.SERVICE_KEY}`, 'x-forwarded-host': ref },
      signal: AbortSignal.timeout(30000),
    })
    if (!ready.ok)
      throw Error('Storage migrations failed: ' + ready.status + ' ' + (await ready.text()))
    await sql`update openstead.projects set storage_port=${port},storage_admin_port=${adminPort} where ref=${ref}`
    if (moved) await docker(['rm', '--force', previous])
    return port
  } catch (error) {
    try {
      await docker(['rm', '--force', storage])
    } catch {}
    if (moved) await docker(['rename', previous, storage])
    throw error
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}
