import { runtimeProjectScope } from './runtime-project-scope.ts'
import { Hono, type Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { randomUUID } from 'node:crypto'
import { generateKeyPair, exportJWK, importJWK, SignJWT, jwtVerify } from 'jose'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import {
  openRuntimeSecrets,
  sealRuntimeSecrets,
  type RuntimeProject,
  type RuntimeSecrets,
} from './project-runtime.ts'
import { ensureProjectAuth } from './project-auth-runtime.ts'
import { ensureProjectStorage } from './project-storage-runtime.ts'
import { refreshRealtimeSigningKeys } from './project-realtime-runtime.ts'
import { publicSigningJwk, type ProjectSigningKey } from './project-signing-key-schema.ts'
const root = '/v1/projects/:ref/config/auth/signing-keys'
export const projectSigningKeys = new Hono<Env>()
async function access(c: Context<Env>, write = false) {
  const p = await projectAccess(c.get('account').id, c.req.param('ref')!, write)
  if (p.mfa_enforced && !c.get('mfaVerified'))
    throw new HTTPException(403, { message: 'Complete MFA verification.' })
  if (!p.runtime_secrets)
    throw new HTTPException(409, { message: 'Project credentials are unavailable.' })
  if (
    !write &&
    (await sql`select 1 from openstead.project_signing_key_rollouts where project_ref=${p.ref}`)
      .length
  )
    throw new HTTPException(503, {
      message: 'Signing keys are being applied to the project runtime. Retry shortly.',
    })
  return p
}
function keyring(secret: RuntimeSecrets, p: RuntimeProject) {
  if (secret.signingKeys.length || !secret.authSigningKey) return secret.signingKeys
  return [
    {
      id: secret.authSigningKey.kid,
      algorithm: secret.authSigningKey.alg,
      status: 'in_use',
      private_jwk: secret.authSigningKey,
      created_at: p.created_at.toISOString(),
      updated_at: p.created_at.toISOString(),
    },
  ].map((k) => ({
    ...k,
    algorithm: z.enum(['RS256', 'ES256', 'EdDSA']).parse(k.algorithm),
    status: 'in_use' as const,
  }))
}
function present(k: ProjectSigningKey) {
  const { private_jwk, ...rest } = k
  return { ...rest, public_jwk: publicSigningJwk(private_jwk) }
}
async function propagate(p: RuntimeProject) {
  await ensureProjectAuth(p)
  if (p.storage_port) await ensureProjectStorage(p)
  if (p.realtime_port) await refreshRealtimeSigningKeys(p)
}
async function mutate(
  c: Context<Env>,
  change: (keys: ProjectSigningKey[], p: RuntimeProject) => Promise<ProjectSigningKey[]>,
  action: string
) {
  const p = await access(c, true)
  if (p.status !== 'ACTIVE_HEALTHY')
    throw new HTTPException(409, { message: 'Resume the project before changing signing keys.' })
  const lock = await sql.reserve(),
    name = 'project-auth:' + p.ref
  const [acquired] = await lock`select pg_try_advisory_lock(hashtext(${name})) as owned`
  if (!acquired.owned) {
    lock.release()
    throw new HTTPException(409, {
      message: 'Another Auth or signing key update is running. Retry when it finishes.',
    })
  }
  try {
    const [fresh] = await sql<RuntimeProject[]>`select * from openstead.projects where ref=${p.ref}`
    const pending =
      await sql`select 1 from openstead.project_signing_key_rollouts where project_ref=${p.ref}`
    if (pending.length)
      throw new HTTPException(409, {
        message: 'A signing key rollout is recovering. Retry after project health recovers.',
      })
    const previous = openRuntimeSecrets(fresh.runtime_secrets!)
    const keys = await change(keyring(previous, fresh), fresh)
    const current = keys.find((k) => k.status === 'in_use')?.private_jwk
    const save = async (
      signingKeys: ProjectSigningKey[],
      authSigningKey: Record<string, string> | undefined,
      queue = false
    ) =>
      sql.begin(async (tx) => {
        const [row] =
          await tx`select runtime_secrets from openstead.projects where ref=${p.ref} for update`
        if (queue)
          await tx`insert into openstead.project_signing_key_rollouts(project_ref,actor_id,action) values(${p.ref},${c.get('account').id},${action})`
        const secrets = { ...openRuntimeSecrets(row.runtime_secrets), signingKeys, authSigningKey }
        await tx`update openstead.projects set runtime_secrets=${sealRuntimeSecrets(secrets)} where ref=${p.ref}`
        return { ...fresh, runtime_secrets: sealRuntimeSecrets(secrets) }
      })
    const desired = await save(keys, current, true)
    try {
      await propagate(desired)
    } catch {
      const rollback = await save(previous.signingKeys, previous.authSigningKey)
      await sql`update openstead.project_signing_key_rollouts set action='project.signing_key_rollout_rolled_back' where project_ref=${p.ref}`
      try {
        await propagate(rollback)
        await sql`delete from openstead.project_signing_key_rollouts where project_ref=${p.ref}`
      } catch {
        throw new HTTPException(503, {
          message:
            'Signing key rollout failed. The previous configuration was restored; runtime recovery needs attention.',
        })
      }
      throw new HTTPException(503, {
        message:
          'Signing key rollout failed. The previous configuration was restored. Retry after checking project health.',
      })
    }
    await sql.begin(async (tx) => {
      await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${c.get('account').id},${p.organization_id},${action},${tx.json({ project_ref: p.ref })})`
      await tx`delete from openstead.project_signing_key_rollouts where project_ref=${p.ref}`
    })
    return keys
  } finally {
    await lock`select pg_advisory_unlock(hashtext(${name}))`
    lock.release()
  }
}
projectSigningKeys.get(root, authenticate, async (c) => {
  const p = await access(c)
  return c.json(keyring(openRuntimeSecrets(p.runtime_secrets!), p).map(present))
})
projectSigningKeys.get(root + '/legacy', authenticate, async (c) => {
  const p = await access(c),
    s = openRuntimeSecrets(p.runtime_secrets!)
  return c.json({
    id: '00000000-0000-0000-0000-000000000000',
    algorithm: 'HS256',
    public_jwk: '',
    status: s.authSigningKey ? 'previously_used' : 'in_use',
    created_at: p.created_at.toISOString(),
    updated_at: p.created_at.toISOString(),
  })
})
projectSigningKeys.post(root, authenticate, async (c) => {
  await access(c, true)
  const body = z
    .object({
      algorithm: z.enum(['RS256', 'ES256', 'EdDSA']),
      status: z.enum(['standby', 'in_use']).default('standby'),
      private_jwk: z.record(z.unknown()).optional(),
    })
    .strict()
    .parse(await c.req.json())
  const id = randomUUID(),
    now = new Date().toISOString()
  let jwk: Record<string, string>
  if (body.private_jwk) {
    if (body.private_jwk.kty === 'oct' || !body.private_jwk.d)
      throw new HTTPException(400, { message: 'Import an asymmetric private signing key.' })
    try {
      const imported = await importJWK(
        { ...body.private_jwk, alg: body.algorithm },
        body.algorithm,
        {
          extractable: true,
        }
      )
      jwk = z
        .record(z.string())
        .parse(
          Object.fromEntries(
            Object.entries(await exportJWK(imported)).filter(([, v]) => typeof v === 'string')
          )
        )
      const proof = await new SignJWT({ test: true })
        .setProtectedHeader({ alg: body.algorithm })
        .sign(imported)
      await jwtVerify(proof, await importJWK(publicSigningJwk(jwk), body.algorithm), {
        algorithms: [body.algorithm],
      })
    } catch {
      throw new HTTPException(400, {
        message: 'The private key does not match the selected signing algorithm.',
      })
    }
  } else {
    const { privateKey } = await generateKeyPair(body.algorithm, { extractable: true })
    jwk = z.record(z.string()).parse(await exportJWK(privateKey))
  }
  jwk = { ...jwk, kid: id, alg: body.algorithm, use: 'sig' }
  const keys = await mutate(
    c,
    async (keys) => {
      if (keys.filter((k) => k.status !== 'revoked').length >= 5)
        throw new HTTPException(409, {
          message: 'Remove an unused signing key before creating another.',
        })
      return [
        ...keys.map((k) =>
          body.status === 'in_use' && k.status === 'in_use'
            ? { ...k, status: 'previously_used' as const, updated_at: now }
            : k
        ),
        {
          id,
          algorithm: body.algorithm,
          status: body.status,
          private_jwk: jwk,
          created_at: now,
          updated_at: now,
        },
      ]
    },
    'project.signing_key_created'
  )
  return c.json(present(keys.find((k) => k.id === id)!), 201)
})
projectSigningKeys.patch(root + '/:id', authenticate, async (c) => {
  const id = c.req.param('id'),
    body = z
      .object({ status: z.enum(['in_use', 'revoked']) })
      .strict()
      .parse(await c.req.json()),
    now = new Date().toISOString()
  const keys = await mutate(
    c,
    async (keys) => {
      const key = keys.find((k) => k.id === id)
      if (!key) throw new HTTPException(404, { message: 'Signing key not found.' })
      if (key.status === 'revoked' || (body.status === 'revoked' && key.status === 'in_use'))
        throw new HTTPException(409, {
          message:
            'Rotate to a standby key before revoking the current key. Revoked keys cannot be reused.',
        })
      return keys.map((k) =>
        k.id === id
          ? { ...k, status: body.status, updated_at: now }
          : body.status === 'in_use' && k.status === 'in_use'
            ? { ...k, status: 'previously_used' as const, updated_at: now }
            : k
      )
    },
    'project.signing_key_updated'
  )
  return c.json(present(keys.find((k) => k.id === id)!))
})
projectSigningKeys.delete(root + '/:id', authenticate, async (c) => {
  const id = c.req.param('id')
  await mutate(
    c,
    async (keys) => {
      const key = keys.find((k) => k.id === id)
      if (!key) throw new HTTPException(404, { message: 'Signing key not found.' })
      if (!['standby', 'revoked'].includes(key.status))
        throw new HTTPException(409, {
          message: 'Revoke a previously used key before deleting it.',
        })
      return keys.filter((k) => k.id !== id)
    },
    'project.signing_key_deleted'
  )
  return c.body(null, 204)
})

let recovering = false
export async function recoverSigningKeyRollouts() {
  if (recovering) return
  recovering = true
  try {
    const pending =
      await sql`select project_ref from openstead.project_signing_key_rollouts where retry_at<=now() and ${runtimeProjectScope('project_ref')} order by created_at limit 5`
    for (const row of pending) {
      const lock = await sql.reserve(),
        name = 'project-auth:' + row.project_ref
      let owned = false
      try {
        const [result] = await lock`select pg_try_advisory_lock(hashtext(${name})) as owned`
        owned = result.owned
        if (!owned) continue
        const [job] =
          await sql`select * from openstead.project_signing_key_rollouts where project_ref=${row.project_ref}`
        if (!job) continue
        const [p] = await sql<
          RuntimeProject[]
        >`select * from openstead.projects where ref=${row.project_ref}`
        if (!p || p.status !== 'ACTIVE_HEALTHY') continue
        await propagate(p)
        await sql.begin(async (tx) => {
          await tx`insert into openstead.audit_events(user_id,organization_id,action,details) values(${job.actor_id},${p.organization_id},${job.action},${tx.json({ project_ref: p.ref, recovered: true })})`
          await tx`delete from openstead.project_signing_key_rollouts where project_ref=${p.ref}`
        })
      } catch {
        await sql`update openstead.project_signing_key_rollouts set retry_at=now()+interval '5 minutes' where project_ref=${row.project_ref}`
        console.error('Signing key runtime recovery failed and will retry.')
      } finally {
        if (owned) await lock`select pg_advisory_unlock(hashtext(${name}))`
        lock.release()
      }
    }
  } finally {
    recovering = false
  }
}
