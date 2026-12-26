import { AwsClient } from 'aws4fetch'
import { z } from 'zod'
import { projectServiceProviders } from './project-service-providers.ts'

export function r2ListedKeys(xml: string, ref: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  if (!xml.includes('<ListBucketResult')) throw Error('Unexpected object listing response.')
  return [...xml.matchAll(/<Key>([^<]*)<\/Key>/g)].map((match) => {
    const key = decodeURIComponent(match[1])
    if (!key.startsWith(ref + '/')) throw Error('Object key does not belong to this project.')
    return key
  })
}

export async function purgeProjectR2Objects(ref: string) {
  z.string()
    .regex(/^[a-f0-9]{20}$/)
    .parse(ref)
  const { r2 } = projectServiceProviders()
  if (!r2) return
  const client = new AwsClient({
    accessKeyId: r2.accessKey,
    secretAccessKey: r2.secretKey,
    service: 's3',
    region: 'auto',
  })
  for (;;) {
    const list = new URL('/' + r2.bucket, r2.endpoint)
    list.searchParams.set('list-type', '2')
    list.searchParams.set('encoding-type', 'url')
    list.searchParams.set('prefix', ref + '/')
    list.searchParams.set('max-keys', '1000')
    const result = await client.fetch(list, { signal: AbortSignal.timeout(15000) })
    if (!result.ok) throw Error('Project object cleanup listing failed.')
    const keys = r2ListedKeys(await result.text(), ref)
    if (!keys.length) return
    for (let i = 0; i < keys.length; i += 8)
      await Promise.all(
        keys.slice(i, i + 8).map(async (key) => {
          const url = new URL(
            '/' + r2.bucket + '/' + key.split('/').map(encodeURIComponent).join('/'),
            r2.endpoint
          )
          const response = await client.fetch(url, {
            method: 'DELETE',
            signal: AbortSignal.timeout(15000),
          })
          if (!response.ok) throw Error('Project object cleanup failed.')
        })
      )
  }
}
