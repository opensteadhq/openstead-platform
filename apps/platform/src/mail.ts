import nodemailer from 'nodemailer'
import { config } from './config.ts'

const transport = nodemailer.createTransport({
  host: config.SMTP_HOST,
  port: config.SMTP_PORT,
  secure: false,
  connectionTimeout: 5000,
  greetingTimeout: 5000,
  socketTimeout: 10000,
})
export async function sendInvitation(email: string, name: string, slug: string, token: string) {
  const link = new URL('/join', config.SITE_URL)
  link.searchParams.set('slug', slug)
  link.searchParams.set('token', token)
  await transport.sendMail({
    from: config.MAIL_FROM,
    to: email,
    subject: 'Join your team on Openstead',
    text: `You have been invited to join ${name} on Openstead.\n\n${link}\n\nThis invitation expires in seven days. Sign in with ${email} to accept it.`,
  })
}

export async function sendAccountMail(email: string, subject: string, text: string) {
  await transport.sendMail({ from: config.MAIL_FROM, to: email, subject, text })
}
