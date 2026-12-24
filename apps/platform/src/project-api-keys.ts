import {
  isLegacyProjectKey,
  disconnectLegacyRealtime,
  disconnectProjectRealtimeKey,
} from './project-api-key-token.ts'
import { Hono, type Context, type Next } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { SignJWT } from 'jose'
import { sql } from './database.ts'
import { authenticate, randomToken, tokenHash, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { openRuntimeSecrets, sealRuntimeSecrets } from './project-runtime.ts'

import type { ProjectKey } from './project-api-key-schema.ts'
export function presentProjectKey(key: ProjectKey, reveal: boolean) {
  return {
    id: key.id,
    type: key.type,
    name: key.name,
    description: key.description,
    api_key: key.type === 'publishable' || reveal ? key.value : '',
    hash: tokenHash(key.value),
    prefix: key.value.slice(0, 24),
    inserted_at: key.created_at,
    updated_at: key.updated_at,
    secret_jwt_template: key.type === 'secret' ? { role: 'service_role' } : null,
  }
}
export async function normalizeProjectKeys(c: Context<Env>, next: Next) {
  const match = /^\/project\/([a-f0-9]{20})\//.exec(c.req.path)
  if (!match || c.req.method === 'OPTIONS') return next()
  const values = [c.req.header('apikey'), c.req.header('authorization')?.replace(/^Bearer /i, '')]
  const opaque = values.filter((v): v is string =>
    Boolean(v?.startsWith('os_publishable_') || v?.startsWith('os_secret_'))
  )
  if (!values.some(Boolean)) return next()
  const [project] =
    await sql`select runtime_secrets from openstead.projects where ref=${match[1]} and status<>'REMOVED'`
  if (!project?.runtime_secrets)
    throw new HTTPException(401, { message: 'Invalid project API key.' })
  const secret = openRuntimeSecrets(project.runtime_secrets)
  if (
    !secret.legacyApiKeysEnabled &&
    (await isLegacyProjectKey(match[1], secret.jwtSecret, values))
  )
    throw new HTTPException(401, {
      message: 'Legacy project API keys are disabled. Use a publishable or secret API key.',
    })
  for (const value of new Set(opaque)) {
    const key = secret.apiKeys.find((k) => tokenHash(k.value) === tokenHash(value))
    if (!key) throw new HTTPException(401, { message: 'Invalid or revoked project API key.' })
    if (key.type === 'secret' && (c.req.header('origin') || c.req.header('sec-fetch-site')))
      throw new HTTPException(403, { message: 'Secret API keys can only be used from a server.' })
    const jwt = await new SignJWT({
      role: key.type === 'secret' ? 'service_role' : 'anon',
      ref: match[1],
      iss: 'openstead-project',
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuedAt()
      .setExpirationTime('60s')
      .sign(Buffer.from(secret.jwtSecret))
    if (c.req.header('apikey') === value) c.req.raw.headers.set('apikey', jwt)
    if (c.req.header('authorization')?.replace(/^Bearer /i, '') === value)
      c.req.raw.headers.set('authorization', 'Bearer ' + jwt)
  }
  return next()
}
const bodySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: z.string().max(1000).nullable().optional(),
    type: z.enum(['publishable', 'secret']),
    secret_jwt_template: z.object({ role: z.literal('service_role') }).optional(),
  })
  .strict()
export const projectApiKeys = new Hono<Env>()
const path = '/v1/projects/:ref/api-keys'
async function access(c: Context<Env>) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, true)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (!p.runtime_secrets)
    throw new HTTPException(409, { message: 'Project credentials are unavailable.' })
  return p
}
projectApiKeys.get(path + '/legacy', authenticate, async (c) => {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  return c.json({
    enabled: p.runtime_secrets ? openRuntimeSecrets(p.runtime_secrets).legacyApiKeysEnabled : true,
  })
})
projectApiKeys.put(path + '/legacy', authenticate, async (c) => {
  const p = await access(c),
    enabled = z.enum(['true', 'false']).parse(c.req.query('enabled')) === 'true'
  await sql.begin(async (tx) => {
    const [row] =
      await tx`select runtime_secrets from openstead.projects where ref=${p.ref} for update`
    const secret = openRuntimeSecrets(row.runtime_secrets)
    if (!enabled && !secret.apiKeys.some((k) => k.type === 'publishable'))
      throw new HTTPException(409, {
        message: 'Create a publishable API key before disabling legacy keys.',
      })
    secret.legacyApiKeysEnabled = enabled
    await tx`update openstead.projects set runtime_secrets=${sealRuntimeSecrets(secret)} where ref=${p.ref}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.legacy_api_keys_updated',${tx.json({ project_ref: p.ref, enabled })})`
  })
  if (!enabled) disconnectLegacyRealtime(p.ref)
  return c.json({ enabled })
})
projectApiKeys.post(path, authenticate, async (c) => {
  const p = await access(c),
    body = bodySchema.parse(await c.req.json()),
    now = new Date().toISOString()
  const key: ProjectKey = {
    id: randomUUID(),
    type: body.type,
    name: body.name,
    description: body.description ?? null,
    value: `os_${body.type}_` + randomToken(),
    created_at: now,
    updated_at: now,
  }
  await sql.begin(async (tx) => {
    const [row] =
      await tx`select runtime_secrets from openstead.projects where ref=${p.ref} for update`
    const secret = openRuntimeSecrets(row.runtime_secrets)
    if (secret.apiKeys.length >= 20)
      throw new HTTPException(409, {
        message: 'Revoke an unused key before creating another. A project supports up to 20 keys.',
      })
    secret.apiKeys.push(key)
    await tx`update openstead.projects set runtime_secrets=${sealRuntimeSecrets(secret)} where ref=${p.ref}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.api_key_created',${tx.json({ project_ref: p.ref, id: key.id, type: key.type })})`
  })
  return c.json(presentProjectKey(key, c.req.query('reveal') === 'true'), 201)
})
projectApiKeys.patch(path + '/:id', authenticate, async (c) => {
  const p = await access(c),
    id = z.string().uuid().parse(c.req.param('id'))
  const body = bodySchema
    .pick({ name: true, description: true })
    .partial()
    .strict()
    .parse(await c.req.json())
  const key = await sql.begin(async (tx) => {
    const [row] =
      await tx`select runtime_secrets from openstead.projects where ref=${p.ref} for update`
    const secret = openRuntimeSecrets(row.runtime_secrets),
      key = secret.apiKeys.find((k) => k.id === id)
    if (!key) throw new HTTPException(404, { message: 'API key not found.' })
    Object.assign(key, body, { updated_at: new Date().toISOString() })
    await tx`update openstead.projects set runtime_secrets=${sealRuntimeSecrets(secret)} where ref=${p.ref}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.api_key_updated',${tx.json({ project_ref: p.ref, id })})`
    return key
  })
  return c.json(presentProjectKey(key, false))
})
projectApiKeys.delete(path + '/:id', authenticate, async (c) => {
  const p = await access(c),
    id = z.string().uuid().parse(c.req.param('id'))
  await sql.begin(async (tx) => {
    const [row] =
      await tx`select runtime_secrets from openstead.projects where ref=${p.ref} for update`
    const secret = openRuntimeSecrets(row.runtime_secrets)
    if (!secret.apiKeys.some((k) => k.id === id))
      throw new HTTPException(404, { message: 'API key not found.' })
    secret.apiKeys = secret.apiKeys.filter((k) => k.id !== id)
    await tx`update openstead.projects set runtime_secrets=${sealRuntimeSecrets(secret)} where ref=${p.ref}`
    await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},'project.api_key_revoked',${tx.json({ project_ref: p.ref, id })})`
  })
  disconnectProjectRealtimeKey(p.ref, id)
  return c.body(null, 204)
})
