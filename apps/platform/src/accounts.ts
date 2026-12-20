import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { config } from './config.ts'
import { randomUUID } from 'node:crypto'
import { randomToken, tokenHash, authenticate, type Env } from './security.ts'

export const accounts = new Hono<Env>()
const emailSchema = z
  .string()
  .trim()
  .email()
  .max(254)
  .transform((email) => email.toLowerCase())
const signupSchema = z.object({
  email: emailSchema,
  password: z
    .string()
    .min(8)
    .max(72)
    .regex(/[a-z]/)
    .regex(/[A-Z]/)
    .regex(/[0-9]/)
    .regex(/[^a-zA-Z0-9]/),
  redirectTo: z.string().url(),
  hcaptchaToken: z.string().nullable().optional(),
})
const signupAttempts = new Map<string, { count: number; expires: number }>()
accounts.post('/signup', async (c) => {
  const body = signupSchema.parse(await c.req.json())
  const redirect = new URL(body.redirectTo)
  if (redirect.origin !== new URL(config.SITE_URL).origin)
    throw new HTTPException(400, { message: 'Invalid account redirect.' })
  const previous = signupAttempts.get(body.email)
  const counter =
    previous && previous.expires > Date.now()
      ? previous
      : { count: 0, expires: Date.now() + 60_000 }
  counter.count += 1
  signupAttempts.set(body.email, counter)
  if (counter.count > 5)
    throw new HTTPException(429, { message: 'Please wait a minute before trying again.' })
  for (const [email, item] of signupAttempts)
    if (item.expires < Date.now()) signupAttempts.delete(email)
  const url = new URL('/signup', config.AUTH_URL)
  url.searchParams.set('redirect_to', redirect.href)
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: body.email,
      password: body.password,
      ...(body.hcaptchaToken
        ? { gotrue_meta_security: { captcha_token: body.hcaptchaToken } }
        : {}),
    }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) {
    if (res.status === 429)
      throw new HTTPException(429, { message: 'Too many attempts. Please try again shortly.' })
    throw new HTTPException(400, {
      message: 'Unable to create this account. Check your email and password or try signing in.',
    })
  }
  return c.json({ message: 'Check your email to verify your Openstead account.' })
})
accounts.post('/reset-password', async (c) => {
  const body = signupSchema.omit({ password: true }).parse(await c.req.json())
  if (new URL(body.redirectTo).origin !== new URL(config.SITE_URL).origin)
    throw new HTTPException(400, { message: 'Invalid account redirect.' })
  const url = new URL('/recover', config.AUTH_URL)
  url.searchParams.set('redirect_to', body.redirectTo)
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: body.email,
      ...(body.hcaptchaToken
        ? { gotrue_meta_security: { captcha_token: body.hcaptchaToken } }
        : {}),
    }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok)
    throw new HTTPException(429, {
      message: 'Please wait before requesting another recovery email.',
    })
  return c.json({ message: 'If this account exists, a recovery email has been sent.' })
})
accounts.use('/profile', authenticate)
accounts.use('/profile/*', authenticate)
accounts.get('/profile', async (c) => {
  const user = c.get('account')
  const [profile] =
    await sql`insert into openstead.profiles(user_id,username) values(${user.id},${user.email.split('@')[0]})
    on conflict(user_id) do update set user_id=excluded.user_id returning *`
  return c.json({
    id: Number(profile.id),
    auth0_id: user.id,
    gotrue_id: user.id,
    primary_email: user.email,
    username: profile.username,
    first_name: profile.first_name,
    last_name: profile.last_name,
    mobile: null,
    is_alpha_user: false,
    is_sso_user: false,
    free_project_limit: 0,
    disabled_features: [
      'billing:all',
      'organization:show_sso_settings',
      'organization:show_legal_documents',
      'dashboard_auth:show_testimonial',
      'integrations:vercel',
      'integrations:github',
    ],
  })
})
accounts.patch('/profile', async (c) => {
  const body = z
    .object({
      username: z.string().trim().min(1).max(80).optional(),
      primary_email: emailSchema.optional(),
      first_name: z.string().trim().max(80).nullable().optional(),
      last_name: z.string().trim().max(80).nullable().optional(),
    })
    .strict()
    .parse(await c.req.json())
  const { primary_email, ...profileFields } = body
  if (primary_email && primary_email !== c.get('account').email.toLowerCase()) {
    const response = await fetch(new URL('/user', config.AUTH_URL), {
      method: 'PUT',
      headers: {
        Authorization: c.req.header('authorization')!,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: primary_email }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok)
      throw new HTTPException(400, { message: 'Unable to update your email. Please try again.' })
  }
  if (Object.keys(profileFields).length)
    await sql`update openstead.profiles set ${sql(profileFields)} where user_id=${c.get('account').id}`
  return c.json({ message: 'Profile updated.' })
})
accounts.post('/profile/audit-login', async (c) => {
  await sql`insert into openstead.audit_events(user_id,action) values(${c.get('account').id},'account.login')`
  return c.json({ success: true })
})
accounts.get('/profile/audit-logs', async (c) => {
  const events =
    await sql`select id,action,created_at from openstead.audit_events where user_id=${c.get('account').id} order by id desc limit 100`
  return c.json(events)
})

accounts.get('/profile/access-tokens', async (c) => {
  const rows =
    await sql`select display_id as id,name,created_at,expires_at,last_used_at from openstead.access_tokens where user_id=${c.get('account').id} order by created_at desc`
  return c.json(
    rows.map((r) => ({ ...r, id: Number(r.id), scope: 'V0', token_alias: 'openstead_cli_…' }))
  )
})
accounts.post('/profile/access-tokens', async (c) => {
  const body = z
    .object({
      name: z.string().trim().min(1).max(100),
      scope: z.literal('V0').optional(),
      expires_at: z.string().datetime().optional(),
    })
    .parse(await c.req.json())
  const expires = body.expires_at ? new Date(body.expires_at) : new Date(Date.now() + 30 * 86400000)
  if (expires.getTime() <= Date.now() || expires.getTime() > Date.now() + 365 * 86400000)
    throw new HTTPException(400, { message: 'Choose an expiration within the next year.' })
  const token = 'openstead_cli_' + randomToken()
  const [row] =
    await sql`insert into openstead.access_tokens(id,user_id,name,token_hash,expires_at) values(${randomUUID()},${c.get('account').id},${body.name},${tokenHash(token)},${expires}) returning display_id as id,name,created_at,expires_at,last_used_at`
  return c.json(
    { ...row, id: Number(row.id), scope: 'V0', token_alias: 'openstead_cli_…', token },
    201
  )
})
accounts.delete('/profile/access-tokens/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'))
  await sql`delete from openstead.access_tokens where display_id=${id} and user_id=${c.get('account').id}`
  return c.json({ success: true })
})
