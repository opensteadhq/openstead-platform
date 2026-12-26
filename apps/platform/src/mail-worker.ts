import { createHash } from 'node:crypto'
import { z } from 'zod'
import { sql } from './database.ts'
import type postgres from 'postgres'
import { sendAccountMail } from './mail.ts'
export async function enqueueMail(
  to: string,
  subject: string,
  body: string,
  key?: string,
  db: postgres.Sql | postgres.TransactionSql = sql
) {
  const recipient = z.string().email().max(254).parse(to),
    title = z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^\r\n]+$/)
      .parse(subject)
  const text = z.string().min(1).max(64000).parse(body)
  await db`insert into openstead.account_mail(recipient,subject,body,dedup_key) values(${recipient},${title},${text},${key ?? null}) on conflict(dedup_key) where dedup_key is not null do nothing`
}
export function mailRetryDelay(attempt: number) {
  return Math.min(86400, 30 * 2 ** Math.min(attempt, 12))
}
export async function runMailDelivery(
  deliver: typeof sendAccountMail = sendAccountMail,
  recipients?: string[]
) {
  for (let n = 0; n < 20; n++) {
    const found = await sql.begin(async (tx) => {
      const [m] =
        await tx`select * from openstead.account_mail where sent_at is null and failed_at is null and next_attempt_at<=now() and (${recipients ?? null}::text[] is null or recipient=any(${recipients ?? null}::text[])) order by next_attempt_at,id limit 1 for update skip locked`
      if (!m) return false
      if (m.dedup_key?.startsWith('project-idle:')) {
        const [relevant] = await tx`
          select 1 from openstead.project_activity a
          join openstead.projects p on p.ref=a.project_ref
          left join openstead.billing_accounts b on b.organization_id=p.organization_id
          where a.warning_mail_id=${m.id} and a.warning_organization_id=p.organization_id
            and p.status='ACTIVE_HEALTHY' and coalesce(b.plan,'free')='free'
        `
        if (!relevant) {
          await tx`delete from openstead.account_mail where id=${m.id}`
          return true
        }
      }
      try {
        const messageId =
          '<' +
          createHash('sha256')
            .update('openstead-mail-' + m.id)
            .digest('hex') +
          '@mail.openstead.tech>'
        await deliver(m.recipient, m.subject, m.body, messageId)
        await tx`update openstead.account_mail set sent_at=now(),last_error=null where id=${m.id}`
      } catch {
        const attempts = m.attempts + 1
        await tx`update openstead.account_mail set attempts=${attempts},next_attempt_at=now()+${mailRetryDelay(attempts)}*interval '1 second',failed_at=${attempts >= 10 ? new Date() : null},last_error='Delivery failed. Check mail provider configuration and retry.' where id=${m.id}`
      }
      return true
    })
    if (!found) break
  }
  await sql`delete from openstead.account_mail where sent_at<now()-interval '30 days'`
  await sql`delete from openstead.support_attachments where created_at<now()-interval '30 days'`
}
