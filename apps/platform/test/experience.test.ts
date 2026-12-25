import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { sql } from '../src/database.ts'
import { notifyOrganization } from '../src/notifications.ts'
import { recordQuotaUsage } from '../src/quota-worker.ts'
import { tokenHash } from '../src/security.ts'
const fixture = JSON.parse(fs.readFileSync('/tmp/openstead-f056-browser.json', 'utf8'))
const tag = 'experience-' + randomBytes(5).toString('hex'),
  ref = randomBytes(10).toString('hex'),
  key = randomUUID()
let org: number, user: string, token: string, otherToken: string, otherUser: string
async function request(path: string, method = 'GET', body?: unknown, auth = token) {
  return fetch('http://localhost:8083' + path, {
    method,
    headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}
after(async () => {
  if (org) {
    await sql`delete from openstead.projects where organization_id=${org}`
    await sql`delete from openstead.organizations where id=${org}`
  }
  if (user) {
    await sql`delete from openstead.support_attachments where user_id=${user} and path like ${user + '/' + key + '%'}`
    await sql`delete from openstead.support_tickets where user_id=${user} and subject like ${tag + '%'}`
    await sql`delete from openstead.account_mail where dedup_key like ${'support:%'} and body like ${'%' + tag + '%'}`
    await sql`delete from openstead.access_tokens where user_id=${user} and name=${tag}`
  }
  if (otherUser) await sql`delete from auth.users where id=${otherUser}`
  await sql.end()
})
test('prepare disposable authenticated experience fixtures', async () => {
  const [u] = await sql`select id from auth.users where email=${fixture.email}`
  user = u.id
  token = 'openstead_cli_' + randomBytes(24).toString('base64url')
  await sql`insert into openstead.access_tokens(id,user_id,name,token_hash,expires_at) values(${randomUUID()},${user},${tag},${tokenHash(token)},now()+interval '1 hour')`
  const [stranger] =
    await sql`insert into auth.users(id,email,email_confirmed_at,created_at,updated_at,raw_app_meta_data,raw_user_meta_data) values(gen_random_uuid(),${tag + '@example.test'},now(),now(),now(),'{}','{}') returning id`
  otherUser = stranger.id
  otherToken = 'openstead_cli_' + randomBytes(24).toString('base64url')
  await sql`insert into openstead.access_tokens(id,user_id,name,token_hash,expires_at) values(${randomUUID()},${otherUser},${tag},${tokenHash(otherToken)},now()+interval '1 hour')`
  const [o] =
    await sql`insert into openstead.organizations(slug,name,billing_email) values(${tag},${tag},${tag + '@example.test'}) returning id`
  org = Number(o.id)
  await sql`insert into openstead.memberships(organization_id,user_id,role) values(${org},${user},'owner')`
  await sql`insert into openstead.projects(ref,organization_id,name,status) values(${ref},${org},${tag},'PAUSED')`
  assert.equal((await request('/platform/profile')).status, 200)
})
test('support ticket persistence, isolation, feedback and satisfaction', async () => {
  const r = await request('/platform/feedback/send', 'POST', {
    subject: tag + ' request',
    message: 'Disposable support acceptance.',
    category: 'Dashboard_bug',
    organizationSlug: tag,
    projectRef: ref,
    allowSupportAccess: false,
  })
  assert.equal(r.status, 200, await r.clone().text())
  const ticket = await r.json()
  assert.match(ticket.conversationId, /^[a-f0-9-]{36}$/)
  const list = await (await request('/platform/support/tickets')).json()
  assert.ok(list.some((t: { id: string }) => t.id === ticket.conversationId))
  assert.equal(
    (
      await request('/platform/support/csat', 'POST', {
        conversation_id: ticket.conversationId,
        satisfied: true,
        comment: 'Verified locally.',
      })
    ).status,
    200
  )
  assert.equal(
    (
      await request(
        '/platform/support/csat',
        'POST',
        { conversation_id: ticket.conversationId, satisfied: false },
        otherToken
      )
    ).status,
    404
  )
  assert.equal(
    (
      await request(
        '/platform/feedback/send',
        'POST',
        {
          subject: tag + ' unauthorized',
          message: 'Cannot access this organization.',
          category: 'Dashboard_bug',
          organizationSlug: tag,
        },
        otherToken
      )
    ).status,
    404
  )
  assert.equal(
    (
      await request('/platform/feedback/send', 'POST', {
        subject: tag + ' feedback',
        message: 'Disposable feedback.',
        category: 'Feedback',
      })
    ).status,
    200
  )
})
test('attachments enforce owner, type, size and expiring signed download', async () => {
  const path = user + '/' + key + '.txt',
    bytes = 'Disposable attachment.'
  const upload = await fetch(
    'http://localhost:8083/platform/support/attachments/support-attachments/' + path,
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'text/plain' },
      body: bytes,
    }
  )
  assert.equal(upload.status, 201, await upload.clone().text())
  const urls = await request('/platform/support/attachment-urls', 'POST', { filenames: [path] })
  assert.equal(urls.status, 200)
  const [url] = await urls.json()
  const download = await fetch(url)
  assert.equal(download.status, 200)
  assert.equal(await download.text(), bytes)
  const bad = new URL(url)
  bad.searchParams.set('expires', '1000000000')
  assert.equal((await fetch(bad)).status, 403)
  assert.equal(
    (await request('/platform/support/attachment-urls', 'POST', { filenames: [path] }, otherToken))
      .status,
    404
  )
  const foreign = await fetch(
    'http://localhost:8083/platform/support/attachments/support-attachments/' + path,
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + otherToken, 'Content-Type': 'text/plain' },
      body: bytes,
    }
  )
  assert.equal(foreign.status, 403)
  assert.equal(
    (
      await request('/platform/support/attachment-urls', 'POST', {
        filenames: [user + '/../../secret'],
      })
    ).status,
    400
  )
})
test('notifications deduplicate, scope and persist seen/archive status', async () => {
  await notifyOrganization(org, tag, 'Warning', 'Disposable usage warning', 'Review usage.', ref)
  await notifyOrganization(org, tag, 'Warning', 'Disposable usage warning', 'Review usage.', ref)
  const r = await request('/platform/notifications?org_slug=' + tag),
    items = await r.json()
  assert.equal(r.status, 200)
  assert.equal(items.length, 1)
  const [item] = items
  assert.equal(item.priority, 'Warning')
  assert.equal(item.data.org_slug, tag)
  assert.equal(
    (
      await (
        await request('/platform/notifications?org_slug=' + tag, 'GET', undefined, otherToken)
      ).json()
    ).length,
    0
  )
  assert.equal(
    (await request('/platform/notifications', 'PATCH', [{ id: item.id, status: 'seen' }])).status,
    200
  )
  assert.equal(
    (await (await request('/platform/notifications?org_slug=' + tag + '&status=seen')).json())
      .length,
    1
  )
  assert.equal(
    (await request('/platform/notifications', 'PATCH', [{ id: item.id, status: 'archived' }]))
      .status,
    200
  )
  assert.equal((await (await request('/platform/notifications?org_slug=' + tag)).json()).length, 0)
  assert.equal(
    (await (await request('/platform/notifications?org_slug=' + tag + '&status=archived')).json())
      .length,
    1
  )
})
test('usage range, dimensions, isolation, CLI discovery and live service status', async () => {
  await recordQuotaUsage(ref, 'EGRESS', 1000, tag + 'a', new Date('2026-01-02T12:00:00Z'))
  await recordQuotaUsage(ref, 'EGRESS', 2000, tag + 'b', new Date('2026-01-03T12:00:00Z'))
  await sql`insert into openstead.quota_sample_history(project_ref,metric,quantity,bucket) values(${ref},'DATABASE_SIZE',14000000,'2026-01-03T12:00:00Z')`
  const query = '?start=2026-01-01T00:00:00Z&end=2026-01-31T23:59:59Z&project_ref=' + ref
  const r = await request('/platform/organizations/' + tag + '/usage' + query),
    data = await r.json()
  assert.equal(r.status, 200)
  const database = data.usages.find((v: { metric: string }) => v.metric === 'DATABASE_SIZE')
  assert.equal(database.project_allocations[0].usage, 14000000)
  const transfer = data.usages.find((v: { metric: string }) => v.metric === 'EGRESS')
  assert.equal(transfer.usage_original, 3000)
  assert.equal(transfer.project_allocations.length, 1)
  const days = await (
    await request('/platform/organizations/' + tag + '/usage/daily' + query)
  ).json()
  assert.equal(days.usages.filter((v: { metric: string }) => v.metric === 'EGRESS').length, 2)
  assert.equal(
    (
      await request(
        '/platform/organizations/' + tag + '/usage' + query,
        'GET',
        undefined,
        otherToken
      )
    ).status,
    404
  )
  assert.equal(
    (
      await request(
        '/platform/organizations/' +
          tag +
          '/usage?start=2020-01-01T00:00:00Z&end=2026-01-01T00:00:00Z'
      )
    ).status,
    400
  )
  assert.equal((await request('/v1/organizations')).status, 200)
  const projects = await request('/v1/projects')
  assert.equal(projects.status, 200)
  assert.equal((await request('/v1/projects/' + ref)).status, 200)
  assert.equal((await request('/platform/projects-resource-warnings?slug=' + tag)).status, 200)
  const status = await fetch('http://localhost:8083/platform/status')
  assert.equal(status.status, 200)
  assert.equal((await status.json()).page_title, 'Openstead status')
})
