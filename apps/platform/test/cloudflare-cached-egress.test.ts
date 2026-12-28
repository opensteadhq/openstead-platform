import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { sql } from '../src/database.ts'

process.env.OPENSTEAD_PROJECT_DOMAIN = 'ostead.click'
process.env.OPENSTEAD_CLOUDFLARE_LOGPUSH_SECRET = randomBytes(32).toString('hex')
const { cachedEgressEvent, cloudflareCachedEgress } = await import('../src/cloudflare-cached-egress.ts')
after(async () => { await sql.end() })

test('only edge-only public project cache hits are attributed and retries deduplicate', async () => {
  const ref = randomBytes(10).toString('hex')
  const [org] = await sql`insert into openstead.organizations(slug,name,billing_email) values(${ref},'Cloudflare test',${ref+'@example.test'}) returning id`
  try {
    await sql`insert into openstead.projects(ref,organization_id,name,status) values(${ref},${org.id},'Cloudflare test','PAUSED')`
    const data = {
      RayID: randomBytes(8).toString('hex'), ParentRayID: '', ClientRequestHost: ref+'.ostead.click',
      ClientRequestPath: '/storage/v1/object/public/bucket/file', ClientRequestMethod: 'GET',
      ClientRequestSource: 'eyeball', CacheCacheStatus: 'hit', OriginResponseStatus: 0,
      EdgeResponseStatus: 200, EdgeResponseBodyBytes: 1234, EdgeEndTimestamp: new Date().toISOString()
    }
    assert.equal(cachedEgressEvent(data,'ostead.click')?.bytes,1234)
    for (const change of [{OriginResponseStatus:200},{CacheCacheStatus:'miss'},{ParentRayID:'parent'},{ClientRequestHost:ref+'.evil.test'},{ClientRequestPath:'/storage/v1/object/sign/file'},{ClientRequestSource:'edgeWorkerFetch'}])
      assert.equal(cachedEgressEvent({...data,...change},'ostead.click'),null)
    const path='/platform/internal/cloudflare/cached-egress'
    const body=gzipSync(Buffer.from(JSON.stringify(data)+'\n'))
    assert.equal((await cloudflareCachedEgress.request(path,{method:'POST',body})).status,401)
    const headers={authorization:'Bearer '+process.env.OPENSTEAD_CLOUDFLARE_LOGPUSH_SECRET,'content-encoding':'gzip'}
    for(let i=0;i<2;i++) assert.equal((await cloudflareCachedEgress.request(path,{method:'POST',headers,body})).status,200)
    const [usage]=await sql`select sum(quantity)::float8 as quantity from openstead.quota_usage where organization_id=${org.id} and metric='CACHED_EGRESS'`
    assert.equal(usage.quantity,1234)
  } finally {
    await sql`delete from openstead.projects where organization_id=${org.id}`
    await sql`delete from openstead.organizations where id=${org.id}`
  }
})
