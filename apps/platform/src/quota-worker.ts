import postgres from 'postgres'
import { randomUUID } from 'node:crypto'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import type { MiddlewareHandler } from 'hono'
import { sql } from './database.ts'
import { openRuntimeSecrets, type RuntimeProject } from './project-runtime.ts'
import { quotaDecision, quotaMetric, quotaPeriod, type QuotaMetric } from './quota-policy.ts'
import { enqueueMail } from './mail-worker.ts'
import { config } from './config.ts'
export async function recordQuotaUsage(
  ref: string,
  metric: QuotaMetric,
  quantity: number,
  id: string = randomUUID(),
  at = new Date()
) {
  z.number().int().nonnegative().safe().parse(quantity)
  quotaMetric.parse(metric)
  if (!quantity) return
  await sql.begin(async (tx) => {
    const [p] =
      await tx`select p.organization_id,b.period_start,b.period_end from openstead.projects p left join openstead.billing_accounts b on b.organization_id=p.organization_id where p.ref=${ref} and p.status<>'REMOVED'`
    if (!p) return
    const added =
      await tx`insert into openstead.quota_usage_events(id,organization_id,project_ref,metric,quantity,occurred_at) values(${id},${p.organization_id},${ref},${metric},${quantity},${at}) on conflict do nothing returning id`
    if (!added.length) return
    await tx`insert into openstead.quota_usage(organization_id,project_ref,metric,period_start,quantity) values(${p.organization_id},${ref},${metric},${p.period_start && new Date(p.period_start) <= at && new Date(p.period_end) > at ? new Date(p.period_start) : quotaPeriod(at)},${quantity}) on conflict(organization_id,project_ref,metric,period_start) do update set quantity=quota_usage.quantity+excluded.quantity,updated_at=now()`
  })
}
export async function quotaState(ref: string, metric: QuotaMetric) {
  const [p] =
    await sql`select p.organization_id,b.period_start,b.period_end,coalesce(b.plan,'free') as plan,coalesce(b.spend_cap,true) as spend_cap from openstead.projects p left join openstead.billing_accounts b on b.organization_id=p.organization_id where p.ref=${ref} and p.status<>'REMOVED'`
  if (!p) throw new HTTPException(404, { message: 'Project not found.' })
  const period =
    p.period_start && new Date(p.period_start) <= new Date() && new Date(p.period_end) > new Date()
      ? new Date(p.period_start)
      : quotaPeriod()
  let quantity = 0
  if (['DATABASE_SIZE', 'STORAGE_SIZE', 'MONTHLY_ACTIVE_USERS'].includes(metric)) {
    const [sample] =
      metric === 'DATABASE_SIZE'
        ? await sql`select quantity,sampled_at from openstead.quota_samples where project_ref=${ref} and metric=${metric}`
        : await sql`select sum(s.quantity)::float8 as quantity,min(s.sampled_at) as sampled_at from openstead.quota_samples s join openstead.projects p on p.ref=s.project_ref where p.organization_id=${p.organization_id} and p.status='ACTIVE_HEALTHY' and s.metric=${metric} and (${metric}<>'MONTHLY_ACTIVE_USERS' or s.period_start=${period})`
    if (!sample?.sampled_at || new Date(sample.sampled_at).getTime() < Date.now() - 300000) {
      if (config.NODE_ENV === 'production')
        throw new HTTPException(503, {
          message: 'Usage verification is temporarily unavailable. Try again shortly.',
        })
    }
    if (config.NODE_ENV === 'production' && metric !== 'DATABASE_SIZE') {
      const [missing] =
        await sql`select count(*)::int as n from openstead.projects p left join openstead.quota_samples s on s.project_ref=p.ref and s.metric=${metric} where p.organization_id=${p.organization_id} and p.status='ACTIVE_HEALTHY' and (s.sampled_at is null or s.sampled_at<now()-interval '5 minutes' or (${metric}='MONTHLY_ACTIVE_USERS' and s.period_start<>${period}))`
      if (missing.n)
        throw new HTTPException(503, {
          message: 'Usage verification is temporarily unavailable. Try again shortly.',
        })
    }
    quantity = Number(sample?.quantity ?? 0)
  } else {
    const [usage] =
      await sql`select coalesce(sum(quantity),0)::float8 as quantity from openstead.quota_usage where organization_id=${p.organization_id} and metric=${metric} and period_start=${period}`
    quantity = usage.quantity
  }
  return {
    ...quotaDecision(p.plan, p.spend_cap, metric, quantity),
    quantity,
    plan: p.plan,
    organizationId: Number(p.organization_id),
    period,
  }
}
export async function requireQuota(ref: string, metric: QuotaMetric) {
  const state = await quotaState(ref, metric)
  if (state.blocked)
    throw new HTTPException(402, {
      message: `This organization's ${metric === 'EGRESS' ? 'transfer' : metric === 'STORAGE_SIZE' ? 'storage' : metric === 'DATABASE_SIZE' ? 'database' : metric === 'MONTHLY_ACTIVE_USERS' ? 'active user' : 'function invocation'} quota is reached. Review usage or update the billing plan.`,
    })
}
export async function reserveFunctionInvocation(ref: string) {
  await sql.begin(async (tx) => {
    const [p] =
      await tx`select p.organization_id,b.period_start,b.period_end,coalesce(b.plan,'free') as plan,coalesce(b.spend_cap,true) as cap from openstead.projects p join openstead.organizations o on o.id=p.organization_id left join openstead.billing_accounts b on b.organization_id=o.id where p.ref=${ref} and p.status<>'REMOVED' for update of o`
    if (!p) throw new HTTPException(404, { message: 'Project not found.' })
    const now = new Date(),
      period =
        p.period_start && new Date(p.period_start) <= now && new Date(p.period_end) > now
          ? new Date(p.period_start)
          : quotaPeriod(now)
    const [usage] =
      await tx`select coalesce(sum(quantity),0)::float8 as quantity from openstead.quota_usage where organization_id=${p.organization_id} and metric='FUNCTION_INVOCATIONS' and period_start=${period}`
    if (quotaDecision(p.plan, p.cap, 'FUNCTION_INVOCATIONS', usage.quantity).blocked)
      throw new HTTPException(402, {
        message:
          'The function invocation quota is reached. Review usage or update the billing plan.',
      })
    await tx`insert into openstead.quota_usage_events(id,organization_id,project_ref,metric,quantity,occurred_at) values(${randomUUID()},${p.organization_id},${ref},'FUNCTION_INVOCATIONS',1,${now})`
    await tx`insert into openstead.quota_usage(organization_id,project_ref,metric,period_start,quantity) values(${p.organization_id},${ref},'FUNCTION_INVOCATIONS',${period},1) on conflict(organization_id,project_ref,metric,period_start) do update set quantity=quota_usage.quantity+1,updated_at=now()`
  })
}
export const enforceGatewayQuota: MiddlewareHandler = async (c, next) => {
  const match =
    /^\/project\/([a-f0-9]{20})(?:\/replicas\/[a-f0-9]{20})?\/(rest|graphql|auth|storage|functions|realtime|compute)\/v1(\/.*)?$/.exec(
      c.req.path
    )
  if (!match || c.req.method === 'OPTIONS') return next()
  const [, ref, service, path = ''] = match
  const recovery =
    service === 'auth' && /^\/(logout|recover|verify|health|\.well-known)(\/|$)/.test(path)
  const removal = c.req.method === 'DELETE'
  if (!recovery && !removal) await requireQuota(ref, 'EGRESS')
  if (service === 'functions') await reserveFunctionInvocation(ref)
  if (
    service === 'storage' &&
    ['POST', 'PUT', 'PATCH'].includes(c.req.method) &&
    /^\/(object|upload|s3)(\/|$)/.test(path) &&
    !/^\/object\/(list|sign|info)(\/|$)/.test(path)
  )
    await requireQuota(ref, 'STORAGE_SIZE')
  if (service === 'rest' && ['POST', 'PUT', 'PATCH'].includes(c.req.method))
    await requireQuota(ref, 'DATABASE_SIZE')
  if (service === 'auth' && /^\/signup(\/|$)/.test(path))
    await requireQuota(ref, 'MONTHLY_ACTIVE_USERS')
  await next()
  if (!c.res.body || c.req.method === 'HEAD') return
  const reader = c.res.body.getReader(),
    headers = new Headers(c.res.headers)
  let bytes = 0,
    finished = false
  const finish = async () => {
    if (finished) return
    finished = true
    await recordQuotaUsage(ref, 'EGRESS', bytes)
  }
  c.res = new Response(
    new ReadableStream({
      async pull(controller) {
        try {
          const result = await reader.read()
          if (result.done) {
            await finish()
            controller.close()
          } else {
            bytes += result.value.byteLength
            controller.enqueue(result.value)
          }
        } catch (error) {
          await finish().catch(() => {})
          controller.error(error)
        }
      },
      async cancel(reason) {
        await reader.cancel(reason)
        await finish()
      },
    }),
    { status: c.res.status, statusText: c.res.statusText, headers }
  )
}
export async function sampleQuotaProject(p: RuntimeProject) {
  if (!p.runtime_secrets || !p.db_port || p.status !== 'ACTIVE_HEALTHY') return
  const secret = openRuntimeSecrets(p.runtime_secrets),
    db = postgres({
      host: '127.0.0.1',
      port: p.db_port,
      username: 'openstead_admin',
      password: secret.adminPassword,
      database: 'postgres',
      max: 1,
      connect_timeout: 3,
      connection: { statement_timeout: 5000, default_transaction_read_only: true },
    })
  try {
    const [billing] =
      await sql`select b.period_start,b.period_end from openstead.billing_accounts b where b.organization_id=${p.organization_id}`
    const period =
      billing?.period_start &&
      new Date(billing.period_start) <= new Date() &&
      new Date(billing.period_end) > new Date()
        ? new Date(billing.period_start)
        : quotaPeriod()
    const [reading] = await db`select pg_database_size(current_database())::float8 as database_size`
    const [schemas] =
      await db`select to_regclass('auth.users') is not null as auth,to_regclass('storage.objects') is not null as storage`
    if ((p.auth_port && !schemas.auth) || (p.storage_port && !schemas.storage))
      throw new Error('Runtime usage schema is unavailable.')
    const [auth] = schemas.auth
      ? await db`select count(*)::float8 as quantity from auth.users where last_sign_in_at>=${period}`
      : [{ quantity: 0 }]
    const [storage] = schemas.storage
      ? await db`select coalesce(sum((metadata->>'size')::bigint),0)::float8 as quantity from storage.objects where metadata->>'size' ~ '^[0-9]+$'`
      : [{ quantity: 0 }]
    reading.active_users = auth.quantity
    reading.storage_size = storage.quantity
    for (const [metric, quantity] of [
      ['DATABASE_SIZE', reading.database_size],
      ['MONTHLY_ACTIVE_USERS', reading.active_users],
      ['STORAGE_SIZE', reading.storage_size],
    ] as const) {
      z.number().int().nonnegative().safe().parse(quantity)
      await sql`insert into openstead.quota_sample_history(project_ref,metric,quantity,bucket) values(${p.ref},${metric},${quantity},date_trunc('hour',now())) on conflict(project_ref,metric,bucket) do update set quantity=excluded.quantity`
      await sql`insert into openstead.quota_samples(project_ref,metric,quantity,period_start) values(${p.ref},${metric},${quantity},${period}) on conflict(project_ref,metric) do update set quantity=excluded.quantity,period_start=excluded.period_start,sampled_at=now()`
    }
  } finally {
    await db.end()
  }
}
export async function notifyQuotaProject(ref: string) {
  for (const metric of quotaMetric.options) {
    const state = await quotaState(ref, metric)
    if (!state.threshold) continue
    const [org] =
      await sql`select o.slug,o.billing_email,b.additional_emails from openstead.organizations o left join openstead.billing_accounts b on b.organization_id=o.id where o.id=${state.organizationId}`
    if (!org) continue
    await sql`insert into openstead.quota_alerts(organization_id,metric,period_start,threshold) values(${state.organizationId},${metric},${state.period},${state.threshold}) on conflict do nothing`
    const body = `Your Openstead organization has used ${state.threshold}% of its ${metric.toLowerCase().replaceAll('_', ' ')} quota.\n\n${state.blocked ? 'Some requests are restricted until usage resets or the plan changes.' : 'Review usage and your spend cap to plan capacity.'}\n\n${config.SITE_URL}/org/${org.slug}/usage`
    for (const recipient of new Set<string>([org.billing_email, ...(org.additional_emails ?? [])]))
      await enqueueMail(
        recipient,
        'Openstead usage notification',
        body,
        `quota:${state.organizationId}:${metric}:${state.period.toISOString()}:${state.threshold}:${recipient}`
      )
  }
}
export async function runQuotaWorker() {
  const projects = await sql<
    RuntimeProject[]
  >`select * from openstead.projects where status='ACTIVE_HEALTHY'`
  for (const p of projects) {
    try {
      await sampleQuotaProject(p)
    } catch {
      console.error('Quota sampling failed for a project; retrying on the next pass.')
      continue
    }
    try {
      await notifyQuotaProject(p.ref)
    } catch {
      console.error('Quota notification failed for a project; retrying on the next pass.')
    }
  }
  await sql`delete from openstead.quota_sample_history where bucket<now()-interval '400 days'`
  await sql`delete from openstead.billing_attempts where created_at<now()-interval '7 days'`
  await sql`delete from openstead.billing_account_attempts where created_at<now()-interval '7 days'`
  await sql`delete from openstead.quota_usage_events where created_at<now()-interval '400 days'`
}
