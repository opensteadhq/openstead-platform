import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { sql } from '../src/database.ts'
import { cachedPublicObject, isCachedEgress } from '../src/storage-cache.ts'
import { reserveMeteredRealtime } from '../src/quota-realtime.ts'
import { consumeQuota } from '../src/quota-consumption.ts'

after(async () => { await sql.end() })

test('cached egress counts only a revalidated public object and bypasses authenticated requests', async () => {
  const url = 'https://example.test/project/abc/storage/v1/object/public/bucket/item'
  const headers = new Headers()
  const first = new Request(url)
  const response = await cachedPublicObject(first, url, headers, async () => new Response('hello', {
    headers: { 'cache-control': 'public, max-age=60', etag: '"abc"', 'content-length': '5' }
  }))
  assert.equal(await response.text(), 'hello')
  assert.equal(isCachedEgress(first), false)
  const second = new Request(url)
  assert.equal(await (await cachedPublicObject(second, url, headers, async () => {
    assert.equal(headers.get('if-none-match'), '"abc"')
    return new Response(null, {status:304})
  })).text(),'hello')
  assert.equal(isCachedEgress(second),true)
  const privateRequest = new Request(url,{headers:{authorization:'Bearer test'}})
  await cachedPublicObject(privateRequest,url,new Headers(),async () => new Response('private'))
  assert.equal(isCachedEgress(privateRequest),false)
})

test('peak connection counts persist, reconnects do not increase peak, and duration and cached egress use the ledger', async () => {
  const ref = randomBytes(10).toString('hex')
  const [org] = await sql`insert into openstead.organizations(slug,name,billing_email) values(${ref},'Meter test',${ref+'@example.test'}) returning id`
  try {
    await sql`insert into openstead.projects(ref,organization_id,name,status) values(${ref},${org.id},'Meter test','PAUSED')`
    const a = await reserveMeteredRealtime(ref)
    const b = await reserveMeteredRealtime(ref)
    await a.release()
    const c = await reserveMeteredRealtime(ref)
    await b.release()
    await c.release()
    await consumeQuota(ref,'CACHED_EGRESS',1024)
    await consumeQuota(ref,'FUNCTION_EXECUTION_DURATION',150000)
    const rows = await sql`select metric,sum(quantity)::float8 as quantity from openstead.quota_usage where organization_id=${org.id} group by metric`
    assert.equal(rows.find(r=>r.metric==='REALTIME_PEAK_CONNECTIONS')?.quantity,2)
    assert.equal(rows.find(r=>r.metric==='CACHED_EGRESS')?.quantity,1024)
    assert.equal(rows.find(r=>r.metric==='FUNCTION_EXECUTION_DURATION')?.quantity,150000)
  } finally {
    await sql`delete from openstead.projects where organization_id=${org.id}`
    await sql`delete from openstead.organizations where id=${org.id}`
  }
})
