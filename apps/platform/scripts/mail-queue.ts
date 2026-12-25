import { sql } from '../src/database.ts'
const [action, id] = process.argv.slice(2)
try {
  if (action === 'status') {
    console.table(
      await sql`select case when sent_at is not null then 'sent' when failed_at is not null then 'failed' else 'pending' end as state,count(*)::int as messages,min(next_attempt_at) filter(where sent_at is null and failed_at is null) as next_attempt from openstead.account_mail group by 1`
    )
  } else if (action === 'retry' && id && /^\d+$/.test(id)) {
    const rows =
      await sql`update openstead.account_mail set attempts=0,failed_at=null,last_error=null,next_attempt_at=now() where id=${id} and sent_at is null and failed_at is not null returning id`
    console.log(
      rows.length ? 'Failed email queued for retry.' : 'No failed email found with this ID.'
    )
  } else
    throw new Error(
      'Usage: node --env-file=.env scripts/mail-queue.ts status | retry <failed-message-id>'
    )
} finally {
  await sql.end()
}
