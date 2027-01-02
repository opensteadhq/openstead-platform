import { cliPermissions, options } from './cli-grant.ts'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { createCipheriv, createECDH, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { sql } from './database.ts'
import { authenticate, randomToken, tokenHash, type Env } from './security.ts'

export const cli = new Hono<Env>()
cli.post('/login', authenticate, async (c) => {
  if (c.get('authKind') !== 'session')
    throw new HTTPException(403, { message: 'Authorize the CLI from your signed-in dashboard.' })
  const sessionId = c.get('verifiedSessionId') ?? null
  const body = z
    .object({
      session_id: z.string().uuid(),
      public_key: z.string().regex(/^04[0-9a-f]{128}$/i),
      organization: z.string().min(1).max(128),
      permissions: z.array(z.enum(options)).max(3),
      token_name: z.string().trim().min(1).max(100).optional(),
    })
    .parse(await c.req.json())
  const [org] = await sql`select o.id::text, o.slug, o.mfa_enforced, m.role from openstead.organizations o
    join openstead.memberships m on m.organization_id=o.id
    where o.slug=${body.organization} and m.user_id=${c.get('account').id}`
  if (!org) throw new HTTPException(403, { message: 'Choose an organization you belong to.' })
  if (org.mfa_enforced && !sessionId)
    throw new HTTPException(403, { message: 'Verify MFA before approving this organization.' })
  const permissions = cliPermissions(org.role, body.permissions)
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  let secret: Buffer
  try {
    secret = ecdh.computeSecret(Buffer.from(body.public_key, 'hex'))
  } catch {
    throw new HTTPException(400, { message: 'Invalid CLI public key. Restart CLI login.' })
  }
  const nonce = randomBytes(12)
  const bearer = 'openstead_cli_' + randomToken()
  const cipher = createCipheriv('aes-256-gcm', secret, nonce)
  const ciphertext = Buffer.concat([
    cipher.update(bearer, 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString('hex')
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${body.session_id}))`
    const existing = await tx`select id from openstead.cli_sessions where id=${body.session_id}`
    if (existing.length)
      throw new HTTPException(409, {
        message: 'This CLI request was already authorized. Start a new CLI login.',
      })
    const tokenId = randomUUID()
    await tx`insert into openstead.access_tokens(id,user_id,name,token_hash,expires_at,cli_mfa_session_id,cli_org_id,cli_permissions) values(${tokenId},${c.get('account').id},${body.token_name ?? 'Openstead CLI'},${'org:' + tokenHash(bearer)},now()+interval '30 days',${sessionId},${org.id},${permissions})`
    await tx`insert into openstead.cli_sessions(id,user_id,token_id,ciphertext,public_key,nonce,code_hash,expires_at) values(${body.session_id},${c.get('account').id},${tokenId},${ciphertext},${ecdh.getPublicKey('hex', 'uncompressed')},${nonce.toString('hex')},${tokenHash(nonce.toString('hex').slice(0, 8))},now()+interval '5 minutes')`
  })
  return c.json({ nonce: nonce.toString('hex') }, 201)
})
cli.on(['GET', 'POST'], '/login/:id', async (c) => {
  const id = z.string().uuid().parse(c.req.param('id'))
  const code = z
    .string()
    .regex(/^[0-9a-f]{8}$/i)
    .parse(c.req.method === 'POST' ? (await c.req.json()).device_code : c.req.query('device_code'))
  const result = await sql.begin(async (tx) => {
    const [session] = await tx`select * from openstead.cli_sessions where id=${id} for update`
    if (
      !session ||
      session.consumed_at ||
      session.attempts >= 5 ||
      new Date(session.expires_at).getTime() <= Date.now()
    )
      return null
    await tx`update openstead.cli_sessions set attempts=attempts+1 where id=${id}`
    if (
      !timingSafeEqual(
        Buffer.from(session.code_hash, 'hex'),
        Buffer.from(tokenHash(code.toLowerCase()), 'hex')
      )
    )
      return null
    await tx`update openstead.cli_sessions set consumed_at=now() where id=${id}`
    const [grant] = await tx`select o.slug,t.cli_permissions from openstead.access_tokens t
      join openstead.organizations o on o.id=t.cli_org_id where t.id=${session.token_id}`
    return {
      organization: grant?.slug,
      permissions: grant?.cli_permissions,
      access_token: session.ciphertext,
      public_key: session.public_key,
      nonce: session.nonce,
    }
  })
  if (!result)
    throw new HTTPException(403, {
      message: 'Invalid, expired or already used CLI verification code. Restart CLI login.',
    })
  c.header('Cache-Control', 'no-store')
  return c.json(result)
})
