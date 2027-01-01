// This host-only cookie is a UI hint, never an authentication credential.
export const MARKETING_SESSION_COOKIE = '__Secure-openstead-session-ui'
export const MARKETING_SESSION_PATH = '/api/identity/session'

export function marketingSessionResponse(request: Request) {
  const origin = request.headers.get('origin')
  const headers = new Headers({ 'Cache-Control': 'private, no-store', Vary: 'Origin' })
  if (
    origin !== 'https://openstead.tech' &&
    origin !== 'https://www.openstead.tech' &&
    origin !== 'https://openstead.io' &&
    origin !== 'https://www.openstead.io'
  ) {
    return new Response(null, { status: 403, headers })
  }
  headers.set('Access-Control-Allow-Origin', origin)
  headers.set('Access-Control-Allow-Credentials', 'true')
  if (request.method !== 'GET') return new Response(null, { status: 405, headers })

  const hint = request.headers
    .get('cookie')
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${MARKETING_SESSION_COOKIE}=`))
    ?.slice(MARKETING_SESSION_COOKIE.length + 1)

  let authenticated: boolean | null = null
  if (hint === '1') authenticated = true
  if (hint === '0') authenticated = false
  return Response.json({ authenticated }, { headers })
}
