import { Hono } from 'hono'
import { authenticate, type Env } from './security.ts'
import { auditRange, readAuditEvents } from './audit.ts'

export const accountAudit = new Hono<Env>()
accountAudit.get('/profile/audit', authenticate, async (c) =>
  c.json(await readAuditEvents(c.get('account'), auditRange.parse(c.req.query())))
)
