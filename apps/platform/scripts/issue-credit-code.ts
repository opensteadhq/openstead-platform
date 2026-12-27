import postgres from 'postgres'
import { creditCodeIssue, generateCreditCode } from '../src/billing-credit-code-issuance.ts'

const [amount, second, third, ...extra] = process.argv.slice(2)
if (!amount || !second || extra.length || !/^\d+$/.test(amount) || !process.env.DATABASE_URL || (second === '--public' && third)) {
  throw Error('Usage: DATABASE_URL=... node scripts/issue-credit-code.ts AMOUNT_CENTS --public | AMOUNT_CENTS EXPIRES_AT [ORGANIZATION_SLUG]')
}

const input = creditCodeIssue.parse({
  amountCents: Number(amount),
  isPublic: second === '--public',
  expiresAt: second === '--public' ? undefined : second,
  organizationSlug: third,
})
const database = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 5 })
try {
  const organization = input.organizationSlug
    ? await database<{ id: number }[]>`select id from openstead.organizations where slug=${input.organizationSlug}`
    : []
  if (input.organizationSlug && organization.length !== 1) {
    throw Error('Organization not found. No code was issued.')
  }

  const { code, hash } = generateCreditCode()
  await database`insert into openstead.billing_credit_codes(code_hash,amount_cents,expires_at,organization_id,is_public)
    values(${hash},${input.amountCents},${input.expiresAt ?? null},${organization[0]?.id ?? null},${input.isPublic})`
  console.log(`Issued ${input.amountCents} cents of credit${input.isPublic ? ' as a public code' : input.organizationSlug ? ` for ${input.organizationSlug}` : ''}.`)
  console.log(`Expires: ${input.expiresAt?.toISOString() ?? 'never'}`)
  console.log(`Code (shown once): ${code}`)
} finally {
  await database.end()
}
