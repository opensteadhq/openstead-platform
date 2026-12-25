import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto'
import { sql } from './database.ts'
import { authenticate, membership, type Env } from './security.ts'
import { projectAccess } from './projects.ts'
import { config } from './config.ts'
import { enqueueMail } from './mail-worker.ts'
export const support = new Hono<Env>()
support.use('/platform/support/attachments/*', bodyLimit({ maxSize: 5 * 1024 * 1024 }))
const bucket = z.enum(['support-attachments', 'feedback-attachments', 'dashboard-logs'])
const objectPath = z
  .string()
  .regex(/^[0-9a-f-]{36}\/[0-9a-f-]{36}\.(txt|log|png|jpg|jpeg|pdf|json|har)$/i)
const signature = (id: string, expires: string) =>
  createHmac('sha256', config.AUTH_JWT_SECRET)
    .update('support:' + id + ':' + expires)
    .digest('hex')
support.post('/platform/support/attachments/:bucket/*', authenticate, async (c) => {
  const b = bucket.parse(c.req.param('bucket')),
    path = objectPath.parse(c.req.path.split('/attachments/' + b + '/')[1])
  if (!path.startsWith(c.get('account').id + '/'))
    throw new HTTPException(403, { message: 'You can upload only your own attachments.' })
  const length = Number(c.req.header('content-length'))
  if (!Number.isSafeInteger(length) || length < 1 || length > 5 * 1024 * 1024)
    throw new HTTPException(413, { message: 'Choose an attachment up to 5 MB.' })
  const bytes = Buffer.from(await c.req.arrayBuffer())
  if (bytes.length !== length)
    throw new HTTPException(400, { message: 'Attachment length does not match.' })
  await sql.begin(async (tx) => {
    await tx`select id from auth.users where id=${c.get('account').id} for update`
    const [total] =
      await tx`select coalesce(sum(octet_length(body)),0)::int as bytes from openstead.support_attachments where user_id=${c.get('account').id} and created_at>now()-interval '1 day'`
    if (total.bytes + length > 25 * 1024 * 1024)
      throw new HTTPException(429, {
        message: 'Daily attachment allowance reached. Try again tomorrow.',
      })
    await tx`insert into openstead.support_attachments(user_id,bucket,path,content_type,body) values(${c.get('account').id},${b},${path},${c.req.header('content-type') ?? 'application/octet-stream'},${bytes})`
  })
  return c.json({ path }, 201)
})
support.post('/platform/support/attachment-urls', authenticate, async (c) => {
  const b = z
    .object({
      bucket: bucket.default('support-attachments'),
      filenames: z.array(objectPath).max(5),
    })
    .parse(await c.req.json())
  const urls = []
  for (const path of b.filenames) {
    const [file] =
      await sql`select id from openstead.support_attachments where user_id=${c.get('account').id} and bucket=${b.bucket} and path=${path}`
    if (!file) throw new HTTPException(404, { message: 'Attachment not found.' })
    const expires = String(Math.floor(Date.now() / 1000) + 900)
    const api = new URL(config.SITE_URL)
    if (config.NODE_ENV !== 'production') api.port = String(config.PORT)
    const origin = process.env.OPENSTEAD_PUBLIC_API_URL
      ? z.string().url().parse(process.env.OPENSTEAD_PUBLIC_API_URL)
      : api.origin
    urls.push(
      `${origin.replace(/\/$/, '')}/platform/support/attachment/${file.id}?expires=${expires}&signature=${signature(file.id, expires)}`
    )
  }
  return c.json(urls)
})
support.get('/platform/support/attachment/:id', async (c) => {
  const id = z.string().uuid().parse(c.req.param('id')),
    q = z
      .object({
        expires: z.string().regex(/^\d{10}$/),
        signature: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(c.req.query())
  if (
    Number(q.expires) < Date.now() / 1000 ||
    Number(q.expires) > Date.now() / 1000 + 901 ||
    !timingSafeEqual(Buffer.from(q.signature, 'hex'), Buffer.from(signature(id, q.expires), 'hex'))
  )
    throw new HTTPException(403, { message: 'Attachment link expired. Generate a new link.' })
  const [file] =
    await sql`select body,content_type,path from openstead.support_attachments where id=${id}`
  if (!file) throw new HTTPException(404, { message: 'Attachment not found.' })
  return new Response(file.body, {
    headers: {
      'Content-Type': file.content_type,
      'Content-Disposition': 'attachment; filename="' + file.path.split('/')[1] + '"',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
})
support.post('/platform/feedback/send', authenticate, async (c, next) => {
  const input = await c.req.json()
  if (input.category === 'Account_deletion') return next()
  const b = z
    .object({
      subject: z.string().trim().min(1).max(200).default('Openstead feedback'),
      message: z.string().trim().min(1).max(64000),
      category: z.string().min(1).max(100),
      severity: z.string().max(50).optional(),
      projectRef: z
        .string()
        .regex(/^[a-f0-9]{20}$/)
        .optional(),
      organizationSlug: z.string().max(150).optional(),
      allowSupportAccess: z.boolean().optional(),
      threadRef: z.string().uuid().optional(),
    })
    .parse(input)
  let orgId: number | undefined
  if (b.organizationSlug)
    orgId = Number((await membership(c.get('account').id, b.organizationSlug)).id)
  if (b.projectRef) {
    const p = await projectAccess(c.get('account').id, b.projectRef)
    if (orgId && Number(p.organization_id) !== orgId)
      throw new HTTPException(400, {
        message: 'Project does not belong to the selected organization.',
      })
    orgId = Number(p.organization_id)
  }

  const id = randomUUID()
  await sql.begin(async (tx) => {
    await tx`select id from auth.users where id=${c.get('account').id} for update`
    const [recent] =
      await tx`select count(*)::int as n from openstead.support_tickets where user_id=${c.get('account').id} and created_at>now()-interval '1 hour'`
    if (recent.n >= 10) {
      c.header('Retry-After', '3600')
      throw new HTTPException(429, { message: 'Too many support requests. Try again in one hour.' })
    }
    await tx`insert into openstead.support_tickets(id,user_id,organization_id,project_ref,subject,message,category,severity,metadata) values(${id},${c.get('account').id},${orgId ?? null},${b.projectRef ?? null},${b.subject},${b.message},${b.category},${b.severity ?? null},${tx.json({ allowSupportAccess: b.allowSupportAccess ?? false })})`
    const inbox = process.env.OPENSTEAD_SUPPORT_INBOX
    if (inbox) {
      z.string().email().parse(inbox)
      await enqueueMail(
        inbox,
        'Openstead support: ' + b.subject,
        `Request ${id} from ${c.get('account').email}\n\n${b.message}`,
        'support-inbox:' + id,
        tx
      )
    }
    await enqueueMail(
      c.get('account').email,
      'Openstead support request received',
      `We received your request: ${b.subject}\n\nReference: ${id}\n\nYour message is stored securely. Reply with this reference when contacting support.`,
      'support:' + id,
      tx
    )
  })
  return c.json({ result: 'ok', conversationId: id })
})
support.get('/platform/support/tickets', authenticate, async (c) =>
  c.json(
    await sql`select id,subject,message,category,severity,created_at from openstead.support_tickets where user_id=${c.get('account').id} order by created_at desc limit 100`
  )
)
support.post('/platform/support/csat', authenticate, async (c) => {
  const b = z
    .object({
      conversation_id: z.string().uuid(),
      satisfied: z.boolean(),
      comment: z.string().max(4000).optional(),
    })
    .parse(await c.req.json())
  const rows =
    await sql`update openstead.support_tickets set satisfied=${b.satisfied},survey_comment=${b.comment ?? null} where id=${b.conversation_id} and user_id=${c.get('account').id} returning id`
  if (!rows.length) throw new HTTPException(404, { message: 'Support request not found.' })
  return c.json({ result: 'success' })
})
