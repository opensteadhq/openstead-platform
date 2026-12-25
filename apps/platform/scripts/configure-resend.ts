import { readFileSync, writeFileSync, chmodSync } from 'node:fs'
import nodemailer from 'nodemailer'
import { z } from 'zod'
const mode = z.enum(['local', 'direct']).parse(process.argv[2])
const key = z
  .string()
  .regex(/^re_[A-Za-z0-9_]+$/)
  .parse(process.env.RESEND_API_KEY)
const from = z.string().email().parse(process.env.AUTH_SMTP_FROM)
const transport = nodemailer.createTransport({
  host: 'smtp.resend.com',
  port: 465,
  secure: true,
  auth: { user: 'resend', pass: key },
  connectionTimeout: 10000,
  socketTimeout: 10000,
})
try {
  await transport.verify()
} finally {
  transport.close()
}
const values: Record<string, string> = {
  RESEND_API_KEY: key,
  MAIL_FROM: `Openstead <${from}>`,
  AUTH_SMTP_FROM: from,
  SMTP_HOST: mode === 'local' ? '127.0.0.1' : 'smtp.resend.com',
  SMTP_PORT: mode === 'local' ? '1025' : '465',
  SMTP_SECURE: String(mode === 'direct'),
  SMTP_USER: mode === 'local' ? '' : 'resend',
  SMTP_PASSWORD: mode === 'local' ? '' : key,
  AUTH_SMTP_HOST: mode === 'local' ? 'mail' : 'smtp.resend.com',
  AUTH_SMTP_PORT: mode === 'local' ? '1025' : '465',
  AUTH_SMTP_USER: mode === 'local' ? '' : 'resend',
  AUTH_SMTP_PASSWORD: mode === 'local' ? '' : key,
  OPENSTEAD_MAIL_RELAY_HOST: mode === 'local' ? 'smtp.resend.com' : '',
  OPENSTEAD_MAIL_RELAY_ENABLED: String(mode === 'local'),
}
const original = readFileSync('.env', 'utf8')
  .split('\n')
  .filter((line) => !Object.hasOwn(values, line.split('=', 1)[0]))
writeFileSync(
  '.env',
  original.join('\n').trimEnd() +
    '\n' +
    Object.entries(values)
      .map(([name, value]) => name + '=' + JSON.stringify(value))
      .join('\n') +
    '\n',
  { mode: 0o600 }
)
chmodSync('.env', 0o600)
console.log(
  'Resend SMTP authentication verified. Ignored mail configuration updated; restart the platform and Auth services.'
)
