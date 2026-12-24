import { createServer, request } from 'node:http'
// An isolated Apache development catalog owns one warehouse and does not multiplex URL prefixes.
createServer((incoming, outgoing) => {
  const url = new URL(incoming.url ?? '/', 'http://catalog')
  const prefix = '/v1/warehouse--table-s3'
  if (url.pathname.startsWith(prefix + '/'))
    url.pathname = '/v1' + url.pathname.slice(prefix.length)
  else if (url.pathname !== '/v1/config') {
    outgoing.writeHead(404)
    outgoing.end()
    return
  }
  const headers = { ...incoming.headers, host: process.env.CATALOG_HOST + ':8181' }
  delete headers.authorization
  const upstream = request(
    {
      hostname: process.env.CATALOG_HOST,
      port: 8181,
      path: url.pathname + url.search,
      method: incoming.method,
      headers,
    },
    (response) => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers)
      response.pipe(outgoing)
    }
  )
  upstream.setTimeout(30000, () => upstream.destroy())
  upstream.on('error', () => {
    if (!outgoing.headersSent) outgoing.writeHead(502)
    outgoing.end()
  })
  incoming.on('aborted', () => upstream.destroy())
  incoming.pipe(upstream)
}).listen(8182, '0.0.0.0')
