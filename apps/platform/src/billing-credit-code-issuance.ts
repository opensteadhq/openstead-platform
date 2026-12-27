import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'

export const creditCodeIssue = z.object({
  amountCents: z.number().int().min(100).max(1_000_000),
  isPublic: z.boolean().default(false),
  expiresAt: z.coerce.date().refine((date) => date.getTime() > Date.now(), 'Expiry must be in the future.').optional(),
  organizationSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).optional(),
}).superRefine((input, ctx) => {
  if (input.isPublic && (input.expiresAt || input.organizationSlug))
    ctx.addIssue({ code: 'custom', message: 'Public codes cannot have an expiry or organization.' })
  if (!input.isPublic && !input.expiresAt)
    ctx.addIssue({ code: 'custom', message: 'One-time codes need an expiry.' })
})

export function generateCreditCode() {
  const code = `OPENSTEAD-${randomBytes(24).toString('base64url')}`
  const hash = createHash('sha256').update(code).digest('hex')
  return { code, hash }
}
