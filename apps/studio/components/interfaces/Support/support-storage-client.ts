import { constructHeaders, fetchHandler } from '@/data/fetchers'
import { API_URL } from '@/lib/constants'

// Keep the original upload component's storage contract while using the account backend.
export const createSupportStorageClient = () => ({
  storage: {
    from: (bucket: string) => ({
      async upload(
        path: string,
        body: Blob,
        _options?: { cacheControl?: string; contentType?: string; upsert?: boolean }
      ) {
        const headers = await constructHeaders({
          'Content-Type': body.type || 'application/octet-stream',
        })
        const response = await fetchHandler(
          `${API_URL}/support/attachments/${encodeURIComponent(bucket)}/${path.split('/').map(encodeURIComponent).join('/')}`,
          { method: 'POST', headers, body }
        )
        const result = await response.json()
        if (!response.ok) return { data: null, error: result }
        return { data: { path }, error: null }
      },
    }),
  },
})
