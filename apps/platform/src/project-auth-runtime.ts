import { runtimeProjectScope } from './runtime-project-scope.ts'
import { managedSmtpEnvironment } from './project-service-providers.ts'
import { ensureProjectServiceEgress } from './project-service-egress.ts'
import { legacyProjectBaseUrl, publicProjectUrl, productionNetwork } from './production-network.ts'
import { publicSigningJwk } from './project-signing-key-schema.ts'
import { drainAuthLogs } from './project-auth-log-collector.ts'
import { generateKeyPair, exportJWK } from 'jose'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import postgres from 'postgres'
import { z } from 'zod'
import { sql } from './database.ts'
import {
  docker,
  openRuntimeSecrets,
  sealRuntimeSecrets,
  runtimeSettings,
  type RuntimeProject,
} from './project-runtime.ts'
import { authConfigSchema, authEnvironment, type ProjectAuthConfig } from './project-auth-config.ts'

export async function projectAuthConfig(p: RuntimeProject) {
  if (!p.runtime_secrets) throw Error('Project credentials are unavailable.')
  return authConfigSchema.parse(openRuntimeSecrets(p.runtime_secrets).authConfig ?? {})
}

export async function ensureProjectAuth(p: RuntimeProject, desired?: ProjectAuthConfig) {
  const ref = z
    .string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(p.ref)
  if (!p.runtime_secrets || !p.db_port) throw Error('The project database is unavailable.')
  await ensureProjectServiceEgress(ref)
  const secrets = openRuntimeSecrets(p.runtime_secrets)
  const config = desired ?? (await projectAuthConfig(p))
  if (config.OAUTH_SERVER_ENABLED && !secrets.authSigningKey) {
    const { privateKey } = await generateKeyPair('RS256', { extractable: true })
    const key = await exportJWK(privateKey)
    secrets.authSigningKey = z.record(z.string()).parse({
      ...Object.fromEntries(Object.entries(key).filter(([, value]) => typeof value === 'string')),
      kid: 'openstead-auth',
      alg: 'RS256',
      use: 'sig',
    })
    await sql`update openstead.projects set runtime_secrets=${sealRuntimeSecrets({ ...secrets, authConfig: config })} where ref=${ref}`
  }
  const base = `openstead-project-${ref}`
  const name = base + '-auth'
  const previous = name + '-previous'
  const admin = postgres({
    host: '127.0.0.1',
    port: p.db_port,
    username: 'openstead_admin',
    password: secrets.adminPassword,
    database: 'postgres',
    max: 1,
    connect_timeout: 5,
    connection: { statement_timeout: 15000 },
  })
  try {
    await admin.begin(async (tx) => {
      const [role] = await tx`select 1 from pg_roles where rolname='supabase_auth_admin'`
      if (!role)
        await tx`create role supabase_auth_admin login nosuperuser nocreatedb nocreaterole noinherit`
      const [alter] =
        await tx`select format('alter role supabase_auth_admin password %L',${secrets.adminPassword}::text) as statement`
      await tx.unsafe(alter.statement)
      await tx`grant connect on database postgres to supabase_auth_admin`
      await tx`alter role supabase_auth_admin set search_path to auth`
      await tx`create extension if not exists "uuid-ossp"`
      await tx`create schema if not exists auth authorization supabase_auth_admin`
      await tx`grant usage,create on schema auth to supabase_auth_admin`
      await tx`grant usage on schema public to supabase_auth_admin`
      await tx`alter default privileges for role supabase_auth_admin in schema auth grant select on tables to postgres`
    })
  } finally {
    await admin.end()
  }
  const containers = (await docker(['ps', '-a', '--format', '{{.Names}}'])).split('\n')
  if (containers.includes(previous)) {
    if (containers.includes(name)) await docker(['rm', '--force', name])
    await docker(['rename', previous, name])
  }
  const hadPrevious = containers.includes(name) || containers.includes(previous)
  let movedPrevious = false
  const temp = await mkdtemp(join(tmpdir(), 'openstead-auth-'))
  const authUrl = publicProjectUrl(ref, 'auth')
  const verifyPath = new URL(authUrl).pathname + '/verify'
  const env: Record<string, string> = {
    ...authEnvironment(
      config,
      process.env.NODE_ENV === 'production'
        ? `${productionNetwork.OPENSTEAD_PUBLIC_API_URL}/project/${ref}/auth/templates`
        : `http://host.docker.internal:8083/project/${ref}/auth/templates`
    ),
    GOTRUE_DB_DRIVER: 'postgres',
    GOTRUE_DB_NAMESPACE: 'auth',
    GOTRUE_DB_DATABASE_URL: `postgres://supabase_auth_admin:${encodeURIComponent(secrets.adminPassword)}@${base}-db:5432/postgres?sslmode=disable`,
    GOTRUE_JWT_DEFAULT_GROUP_NAME: 'authenticated',
    GOTRUE_JWT_AUD: 'authenticated',
    GOTRUE_JWT_ADMIN_ROLES: 'service_role',
    GOTRUE_JWT_SECRET: secrets.jwtSecret,
    GOTRUE_JWT_ISSUER: `${legacyProjectBaseUrl(ref)}/auth/v1`,
    API_EXTERNAL_URL: authUrl,
    GOTRUE_MAILER_URLPATHS_CONFIRMATION: verifyPath,
    GOTRUE_API_HOST: '0.0.0.0',
    PORT: '9999',
    GOTRUE_MAILER_URLPATHS_RECOVERY: verifyPath,
    GOTRUE_MAILER_URLPATHS_INVITE: verifyPath,
    GOTRUE_MAILER_URLPATHS_EMAIL_CHANGE: verifyPath,
    GOTRUE_SMTP_HOST: config.SMTP_HOST || 'host.docker.internal',
    ...managedSmtpEnvironment(config.SMTP_HOST, process.env, {
      rate: config.RATE_LIMIT_EMAIL_SENT,
      frequency: config.SMTP_MAX_FREQUENCY,
    }),
  }
  if (secrets.authSigningKey || secrets.signingKeys.length) {
    env.GOTRUE_JWT_KEY_ID = secrets.authSigningKey?.kid ?? 'legacy'
    env.GOTRUE_JWT_KEYS = JSON.stringify([
      ...(secrets.authSigningKey
        ? [{ ...secrets.authSigningKey, key_ops: ['sign', 'verify'] }]
        : []),
      ...secrets.signingKeys
        .filter((k) => k.status !== 'revoked' && k.id !== secrets.authSigningKey?.kid)
        .map((k) => ({ ...publicSigningJwk(k.private_jwk), key_ops: ['verify'] })),
      {
        kty: 'oct',
        k: Buffer.from(secrets.jwtSecret).toString('base64url'),
        kid: 'legacy',
        alg: 'HS256',
        use: 'sig',
        key_ops: secrets.authSigningKey ? ['verify'] : ['sign', 'verify'],
      },
    ])
  }
  for (const provider of [
    'APPLE',
    'AZURE',
    'BITBUCKET',
    'DISCORD',
    'FACEBOOK',
    'FIGMA',
    'GITHUB',
    'GITLAB',
    'GOOGLE',
    'KAKAO',
    'KEYCLOAK',
    'LINKEDIN_OIDC',
    'SLACK_OIDC',
    'NOTION',
    'SLACK',
    'SPOTIFY',
    'TWITCH',
    'TWITTER',
    'X',
    'WORKOS',
    'ZOOM',
  ])
    env[`GOTRUE_EXTERNAL_${provider}_REDIRECT_URI`] = `${legacyProjectBaseUrl(ref)}/auth/v1/callback`
  try {
    await writeFile(
      join(temp, 'auth.env'),
      Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n') + '\n',
      { mode: 0o600 }
    )
    if (hadPrevious) {
      await docker(['rename', name, previous])
      movedPrevious = true
    }
    await docker([
      'run',
      '-d',
      '--name',
      name,
      '--label',
      `openstead.project=${ref}`,
      '--label',
      `openstead.auth-config=${authRevision(config)}`,
      '--network',
      base,
      '--memory',
      '256m',
      '--cpus',
      '0.25',
      '--pids-limit',
      '128',
      '--restart',
      'unless-stopped',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--log-opt',
      'max-size=10m',
      '--log-opt',
      'max-file=3',
      '--env-file',
      join(temp, 'auth.env'),
      '-p',
      '127.0.0.1::9999',
      runtimeSettings.OPENSTEAD_AUTH_IMAGE,
    ])
    const port = Number((await docker(['port', name, '9999/tcp'])).split(':').at(-1))
    let healthy = false
    for (let i = 0; i < 40 && !healthy; i++) {
      try {
        healthy = (
          await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })
        ).ok
      } catch {}
      if (!healthy) await new Promise((r) => setTimeout(r, 250))
    }
    if (!healthy)
      throw Error('Auth did not become healthy. The previous configuration was retained.')
    const db = postgres({
      host: '127.0.0.1',
      port: p.db_port,
      username: 'openstead_admin',
      password: secrets.adminPassword,
      database: 'postgres',
      max: 1,
    })
    try {
      await db`create or replace function auth.uid() returns uuid language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub'))::uuid $$`
      await db`create or replace function auth.role() returns text language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claim.role',true),''),(nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'role')) $$`
      await db`create or replace function auth.jwt() returns jsonb language sql stable as $$ select nullif(current_setting('request.jwt.claims',true),'')::jsonb $$`
      await db`grant usage on schema auth to anon,authenticated,service_role`
      await db`grant execute on function auth.uid(),auth.role(),auth.jwt() to anon,authenticated,service_role`
      await db`grant usage on schema auth to postgres`
      await db`grant select on all tables in schema auth to postgres`
      for (const table of ['users', 'identities', 'mfa_factors', 'sessions', 'audit_log_entries']) {
        const [policy] =
          await db`select 1 from pg_policies where schemaname='auth' and tablename=${table} and policyname='openstead_dashboard_read'`
        if (!policy)
          await db`create policy openstead_dashboard_read on auth.${db(table)} for select to postgres using(true)`
      }
    } finally {
      await db.end()
    }
    if (hadPrevious) {
      await docker(['stop', '--time', '5', previous])
      await drainAuthLogs(ref, previous, runtimeSettings.OPENSTEAD_DOCKER_CONTEXT)
    }
    await sql`update openstead.projects set auth_port=${port} where ref=${ref}`
    if (hadPrevious) await docker(['rm', '--force', previous])
    return port
  } catch (error) {
    if (!hadPrevious || movedPrevious) {
      try {
        await docker(['rm', '--force', name])
      } catch {}
    }
    if (movedPrevious) {
      await docker(['rename', previous, name])
      await docker(['start', name])
    }
    throw error
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

function authRevision(config: ProjectAuthConfig) {
  return createHash('sha256')
    .update(
      '3:' +
        JSON.stringify(
          process.env.NODE_ENV === 'production'
            ? {
                config,
                origin: productionNetwork.OPENSTEAD_PUBLIC_API_URL,
                projectDomain: productionNetwork.OPENSTEAD_PROJECT_DOMAIN,
                image: runtimeSettings.OPENSTEAD_AUTH_IMAGE,
                managedSmtp: managedSmtpEnvironment(config.SMTP_HOST, process.env, {
                  rate: config.RATE_LIMIT_EMAIL_SENT,
                  frequency: config.SMTP_MAX_FREQUENCY,
                }),
              }
            : config
        )
    )
    .digest('hex')
}
let reconciling = false
export async function reconcileProjectAuth() {
  if (reconciling) return
  reconciling = true
  try {
    const projects = await sql<
      RuntimeProject[]
    >`select * from openstead.projects where status='ACTIVE_HEALTHY' and runtime_secrets is not null and db_port is not null and ${runtimeProjectScope('ref')}`
    for (const project of projects) {
      const connection = await sql.reserve()
      const lock = 'project-auth:' + project.ref
      let locked = false
      try {
        const [result] = await connection`select pg_try_advisory_lock(hashtext(${lock})) as locked`
        locked = result.locked
        if (!locked) continue
        const [current] = await sql<
          RuntimeProject[]
        >`select * from openstead.projects where ref=${project.ref} and status='ACTIVE_HEALTHY'`
        if (!current) continue
        const desired = await projectAuthConfig(current)
        let revision = ''
        try {
          revision = await docker([
            'inspect',
            '--format',
            '{{index .Config.Labels "openstead.auth-config"}}',
            `openstead-project-${current.ref}-auth`,
          ])
        } catch {}
        if (!current.auth_port || revision !== authRevision(desired))
          await ensureProjectAuth(current, desired)
      } finally {
        if (locked) await connection`select pg_advisory_unlock(hashtext(${lock}))`
        connection.release()
      }
    }
  } finally {
    reconciling = false
  }
}
