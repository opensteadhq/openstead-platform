type Entry = { etag: string; headers: Headers; body: Uint8Array }
const cache = new Map<string, Entry>()
const hits = new WeakSet<Request>()
const maxObject = 1024 * 1024
const maxEntries = 32

export function isCachedEgress(request: Request) {
  return hits.has(request)
}

// Revalidate each public object at the origin before serving cached bytes.
// Credentials, ranges, conditional requests and arbitrary query strings bypass this cache.
export async function cachedPublicObject(request: Request, key: string, headers: Headers, fetchOrigin: () => Promise<Response>) {
  const url = new URL(request.url)
  if (request.method !== 'GET' || !/\/storage\/v1\/object\/public\//.test(url.pathname) || url.search ||
      ['authorization','apikey','cookie','range','if-none-match','if-modified-since','origin'].some(h => request.headers.has(h)))
    return fetchOrigin()
  const existing = cache.get(key)
  if (existing) headers.set('if-none-match', existing.etag)
  const response = await fetchOrigin()
  if (existing && response.status === 304 && !/private|no-store/i.test(response.headers.get('cache-control') ?? '')) {
    hits.add(request)
    return new Response(existing.body.slice(), { headers: existing.headers })
  }
  cache.delete(key)
  const size = Number(response.headers.get('content-length'))
  const etag = response.headers.get('etag')
  const policy = response.headers.get('cache-control') ?? ''
  if (response.status !== 200 || !etag || !size || size > maxObject ||
      !/\bpublic\b/i.test(policy) || /no-store|private|no-cache/i.test(policy) ||
      response.headers.has('vary') || response.headers.has('set-cookie') || response.headers.has('content-encoding'))
    return response
  const body = new Uint8Array(await response.arrayBuffer())
  if (body.length <= maxObject) {
    if (cache.size >= maxEntries) cache.delete(cache.keys().next().value!)
    cache.set(key, { etag, headers: new Headers(response.headers), body })
  }
  return new Response(body, { status: response.status, headers: response.headers })
}
