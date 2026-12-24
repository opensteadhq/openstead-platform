import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Plugin } from 'vite'

export function passkeyCheckPlugin(root: string): Plugin {
  return {
    name: 'openstead-manual-passkey-check',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const path = request.url?.split('?')[0]
        if (
          !['/__openstead-passkey-check', '/__openstead-passkey-check/session'].includes(path ?? '')
        )
          return next()
        if (
          !['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress ?? '')
        ) {
          response.statusCode = 403
          response.end()
          return
        }
        if (request.method !== 'GET') {
          response.statusCode = 405
          response.end()
          return
        }
        const origin = request.headers.origin
        let sameOrigin = true
        try {
          sameOrigin = !origin || new URL(origin).host === request.headers.host
        } catch {
          sameOrigin = false
        }
        if (!sameOrigin) {
          response.statusCode = 403
          response.end()
          return
        }
        response.setHeader('Cache-Control', 'no-store')
        try {
          if (path?.endsWith('/session')) {
            const session = await readFile(
              join(root, 'tests/manual/passkey-session.local.json'),
              'utf8'
            )
            response.setHeader('Content-Type', 'application/json')
            response.end(session)
          } else {
            const html = await readFile(join(root, 'tests/manual/passkey-check.html'), 'utf8')
            response.setHeader('Content-Type', 'text/html')
            response.end(await server.transformIndexHtml(path!, html))
          }
        } catch {
          response.statusCode = 404
          response.end('Prepare the disposable local passkey fixture first.')
        }
      })
    },
  }
}
