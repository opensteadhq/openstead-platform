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
      token_name: z.string().trim().min(1).max(100).optional(),
    })
    .parse(await c.req.json())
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
    await tx`insert into openstead.access_tokens(id,user_id,name,token_hash,expires_at,cli_mfa_session_id) values(${tokenId},${c.get('account').id},${body.token_name ?? 'Openstead CLI'},${tokenHash(bearer)},now()+interval '30 days',${sessionId})`
    await tx`insert into openstead.cli_sessions(id,user_id,token_id,ciphertext,public_key,nonce,code_hash,expires_at) values(${body.session_id},${c.get('account').id},${tokenId},${ciphertext},${ecdh.getPublicKey('hex', 'uncompressed')},${nonce.toString('hex')},${tokenHash(nonce.toString('hex').slice(0, 8))},now()+interval '5 minutes')`
  })
  return c.json({ nonce: nonce.toString('hex') }, 201)
})
cli.get('/login/:id', async (c) => {
  const id = z.string().uuid().parse(c.req.param('id'))
  const code = z
    .string()
    .regex(/^[0-9a-f]{8}$/i)
    .parse(c.req.query('device_code'))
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
    return {
      access_token: session.ciphertext,
      public_key: session.public_key,
      nonce: session.nonce,
    }
  })
  if (!result)
    throw new HTTPException(403, {
      message: 'Invalid, expired or already used CLI verification code. Restart CLI login.',
    })
  return c.json(result)
})
