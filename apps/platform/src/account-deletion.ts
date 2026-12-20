import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { sql } from './database.ts'
import { sendAccountMail } from './mail.ts'
import { authenticate, type Env } from './security.ts'

export const accountDeletion = new Hono<Env>()
accountDeletion.post('/feedback/send', authenticate, async (c) => {
  const body = z
    .object({ category: z.string(), subject: z.string(), message: z.string() })
    .parse(await c.req.json())
  if (body.category !== 'Account_deletion')
    throw new HTTPException(501, { message: 'Support tickets are not configured yet.' })
  if (
    body.subject !== 'Account Deletion Request' ||
    body.message !== 'I want to delete my account.'
  )
    throw new HTTPException(400, {
      message: 'Use the account deletion form to submit this request.',
    })
  if (c.req.header('authorization')?.startsWith('Bearer openstead_cli_'))
    throw new HTTPException(403, {
      message: 'Sign in through your browser to request account deletion.',
    })
  const user = c.get('account')
  await sql.begin(async (tx) => {
    await tx`select id from auth.users where id=${user.id} for update`
    const [membership] =
      await tx`select 1 from openstead.memberships where user_id=${user.id} limit 1`
    if (membership)
      throw new HTTPException(409, {
        message: 'Leave or delete all your organizations before requesting account deletion.',
      })
    const [request] =
      await tx`insert into openstead.account_deletion_requests(user_id) values(${user.id}) on conflict do nothing returning user_id`
    if (!request) return
    await tx`insert into openstead.audit_events(user_id,action) values(${user.id},'account.deletion_requested')`
    await tx`insert into openstead.account_mail(recipient,subject,body) values(${user.email},'Openstead account deletion requested',${'Your account deletion request has been received. Your account and its personal data will be removed within 30 days. If you join or create an organization before deletion, the request will be cancelled to protect that organization.'})`
  })
  return c.json({ result: 'ok' })
})

export async function runAccountMaintenance() {
  const requests = await sql<
    { user_id: string }[]
  >`select user_id from openstead.account_deletion_requests where execute_after<=now() order by execute_after limit 20`
  for (const request of requests) {
    await sql.begin(async (tx) => {
      // Lock the Auth user before checking membership: concurrent foreign-key inserts must wait.
      const [user] =
        await tx`select id,email from auth.users where id=${request.user_id} for update`
      if (!user) return
      const [pending] =
        await tx`select user_id from openstead.account_deletion_requests where user_id=${user.id} and execute_after<=now() for update`
      if (!pending) return
      const [membership] =
        await tx`select 1 from openstead.memberships where user_id=${user.id} limit 1`
      if (membership) {
        await tx`delete from openstead.account_deletion_requests where user_id=${user.id}`
        await tx`insert into openstead.audit_events(user_id,action) values(${user.id},'account.deletion_cancelled')`
        await tx`insert into openstead.account_mail(recipient,subject,body) values(${user.email},'Openstead account deletion cancelled',${'Your account was not deleted because it now belongs to an organization. Leave or delete all your organizations, then submit a new deletion request from account preferences.'})`
        return
      }
      await tx`delete from openstead.invitations where created_by=${user.id} or email=${user.email}`
      await tx`delete from auth.audit_log_entries where payload->>'actor_id'=${user.id}`
      await tx`delete from openstead.audit_events where user_id=${user.id}`
      await tx`delete from auth.flow_state where user_id=${user.id}`
      await tx`delete from auth.refresh_tokens where user_id=${user.id}`
      await tx`delete from auth.users where id=${user.id}`
      await tx`insert into openstead.account_mail(recipient,subject,body) values(${user.email},'Openstead account deleted',${'Your Openstead account and its personal data have been deleted. You can no longer sign in with this account.'})`
    })
  }
  await sql.begin(async (tx) => {
    const messages = await tx<
      { id: string; recipient: string; subject: string; body: string }[]
    >`select id,recipient,subject,body from openstead.account_mail order by id limit 20 for update skip locked`
    for (const message of messages) {
      await sendAccountMail(message.recipient, message.subject, message.body)
      await tx`delete from openstead.account_mail where id=${message.id}`
    }
  })
}
