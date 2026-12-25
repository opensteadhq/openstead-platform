import type postgres from 'postgres'
import nodemailer from 'nodemailer'
import { z } from 'zod'
import { createHash } from 'node:crypto'
import { config } from './config.ts'
import { enqueueMail } from './mail-worker.ts'
const smtp = z
  .object({
    user: z.string().optional(),
    password: z.string().optional(),
    secure: z.enum(['true', 'false']).default('false'),
  })
  .parse({
    user: process.env.SMTP_USER,
    password: process.env.SMTP_PASSWORD,
    secure: process.env.SMTP_SECURE,
  })
if (Boolean(smtp.user) !== Boolean(smtp.password))
  throw new Error('Configure both SMTP_USER and SMTP_PASSWORD.')
const transport = nodemailer.createTransport({
  host: config.SMTP_HOST,
  port: config.SMTP_PORT,
  secure: smtp.secure === 'true',
  requireTLS: config.NODE_ENV === 'production',
  ...(smtp.user && smtp.password ? { auth: { user: smtp.user, pass: smtp.password } } : {}),
  connectionTimeout: 5000,
  greetingTimeout: 5000,
  socketTimeout: 10000,
})
export async function sendInvitation(
  email: string,
  name: string,
  slug: string,
  token: string,
  db?: postgres.TransactionSql
) {
  const link = new URL('/join', config.SITE_URL)
  link.searchParams.set('slug', slug)
  link.searchParams.set('token', token)
  await enqueueMail(
    email,
    'Join your team on Openstead',
    `You have been invited to join ${name} on Openstead.\n\n${link}\n\nThis invitation expires in seven days. Sign in with ${email} to accept it.`,
    createHash('sha256')
      .update('invite:' + token)
      .digest('hex'),
    db
  )
}
export async function sendAccountMail(
  email: string,
  subject: string,
  text: string,
  messageId?: string
) {
  await transport.sendMail({ from: config.MAIL_FROM, to: email, subject, text, messageId })
}
