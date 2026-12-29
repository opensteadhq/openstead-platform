import { createHash } from 'node:crypto'

const leadId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
type Purchase = { id: string; amount: number; currency: string }

export function xEmail(request: Request, consent: unknown, email: string) {
  if (
    consent !== true ||
    request.headers.get('sec-gpc') === '1' ||
    !process.env.X_PIXEL_TOKEN?.trim()
  )
    return
  if (!email?.trim()) return
  return createHash('sha256').update(email.trim().toLowerCase()).digest('hex')
}

export function reportXSignup(request: Request, id: unknown, email: string) {
  if (typeof id !== 'string' || !leadId.test(id)) return
  const hash = xEmail(request, true, email)
  if (hash) void send('tw-qmxyf-qmxyh', id, hash)
}

export function reportXPurchase(hash: string | undefined, purchase?: Purchase) {
  if (!hash || !purchase?.id || !Number.isSafeInteger(purchase.amount) || purchase.amount <= 0)
    return
  // Studio and the credit ledger bill in USD cents.
  if (purchase.currency !== 'usd') return
  void send('tw-qmxyf-qmxyg', purchase.id, hash, purchase)
}

async function send(eventId: string, id: string, hash: string, purchase?: Purchase) {
  const token = process.env.X_PIXEL_TOKEN?.trim()
  if (!token || !/^[a-f0-9]{64}$/.test(hash)) return
  try {
    const conversion = {
      conversion_id: id,
      conversion_time: new Date().toISOString(),
      event_id: eventId,
      identifiers: [{ hashed_email: hash }],
      ...(purchase && {
        value: purchase.amount / 100,
        price_currency: purchase.currency.toUpperCase(),
      }),
    }
    const response = await fetch('https://ads-api.x.com/12/measurement/conversions/qmxyf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Pixel-Token': token },
      body: JSON.stringify({ conversions: [conversion] }),
      signal: AbortSignal.timeout(4000),
      redirect: 'error',
    })
    console.info('X conversion', eventId, response.status)
  } catch {
    // Ad delivery must not affect the outcome of an account or payment request.
    console.warn('X conversion request failed', eventId)
  }
}
