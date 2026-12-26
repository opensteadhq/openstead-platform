import { productionNetwork, projectHostRef } from './production-network.ts'

const projectServicePath =
  /^\/(?:(?:rest|graphql|auth|storage|functions|realtime|compute)\/v1(?:\/|$)|auth\/templates(?:\/|$)|replicas\/[a-f0-9]{20}\/rest\/v1(?:\/|$))/

export function routeProjectHost<T extends unknown[]>(
  handler: (request: Request, ...args: T) => Response | Promise<Response>,
  settings = productionNetwork
) {
  return (request: Request, ...args: T) => {
    if (!settings.OPENSTEAD_PROJECT_DOMAIN) return handler(request, ...args)
    const url = new URL(request.url)
    const domain = settings.OPENSTEAD_PROJECT_DOMAIN
    if (url.hostname !== domain && !url.hostname.endsWith('.' + domain)) {
      return handler(request, ...args)
    }

    const ref = projectHostRef(url.hostname, settings)
    if (!ref || settings.OPENSTEAD_SERVICE_ROLE === 'control' || (url.pathname !== '/' && !projectServicePath.test(url.pathname))) {
      return Response.json({ message: 'Project route not found.' }, { status: 404 })
    }

    url.pathname = `/project/${ref}${url.pathname}`
    const rewritten = new Request(url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: request.signal,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' })
    return handler(rewritten, ...args)
  }
}
