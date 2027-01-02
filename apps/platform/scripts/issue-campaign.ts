import postgres from 'postgres'
import { campaign, digest } from '../src/campaign.ts'
const [name, amount, limit, days, until, ...extra] = process.argv.slice(2)
const c = campaign.parse({
  name,
  amount: Number(amount),
  limit: Number(limit),
  days: Number(days),
  until,
})
if (extra.length || !process.env.DATABASE_URL)
  throw Error('Require DATABASE_URL and NAME CENTS LIMIT VALID_DAYS CLOSES_AT')
const db = postgres(process.env.DATABASE_URL, { max: 1 })
try {
  await db.begin(async (tx) => {
    const hash = digest(c.name)
    const [old] = await tx`select 1 from openstead.billing_credit_codes where code_hash=${hash}`
    if (old) throw Error('Already in use')
    await tx`insert into openstead.pro_campaigns(hash,cents,max_claims,valid_days,closes) values(${hash},${c.amount},${c.limit},${c.days},${c.until})`
  })
  console.log('Issued', c.name, 'maximum promotional cents', c.amount * c.limit)
} finally {
  await db.end()
}
