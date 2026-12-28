import type postgres from 'postgres'
export async function migrateServiceWorkers(tx: postgres.TransactionSql) {
  await tx`create table if not exists openstead.quota_realtime_leases(id uuid primary key, organization_id bigint not null references openstead.organizations(id) on delete cascade, project_ref text not null, expires_at timestamptz not null)`
  await tx`create table if not exists openstead.quota_realtime_daily_peak(organization_id bigint not null references openstead.organizations(id) on delete cascade, day date not null, quantity bigint not null, primary key(organization_id,day))`
  await tx`create index if not exists quota_realtime_leases_org on openstead.quota_realtime_leases(organization_id,expires_at)`
  await tx`create table if not exists openstead.quota_active_users(organization_id bigint not null references openstead.organizations(id) on delete cascade,project_ref text not null references openstead.projects(ref) on delete cascade,user_id uuid not null,period_start timestamptz not null,primary key(organization_id,project_ref,user_id,period_start))`

  await tx`alter table openstead.billing_accounts add column if not exists period_start timestamptz,add column if not exists period_end timestamptz`
  await tx`alter table openstead.account_mail add column if not exists dedup_key text`
  await tx`alter table openstead.account_mail add column if not exists attempts integer not null default 0`
  await tx`alter table openstead.account_mail add column if not exists next_attempt_at timestamptz not null default now()`
  await tx`alter table openstead.account_mail add column if not exists failed_at timestamptz`
  await tx`alter table openstead.account_mail add column if not exists last_error text`
  await tx`create unique index if not exists account_mail_dedup on openstead.account_mail(dedup_key) where dedup_key is not null`
  await tx`create index if not exists account_mail_pending on openstead.account_mail(next_attempt_at,id) where sent_at is null and failed_at is null`
  await tx`create table if not exists openstead.quota_usage(
    organization_id bigint not null references openstead.organizations(id) on delete cascade,
    project_ref text not null, metric text not null, period_start timestamptz not null,
    quantity bigint not null check(quantity>=0), updated_at timestamptz not null default now(),
    primary key(organization_id,project_ref,metric,period_start))`
  await tx`create table if not exists openstead.quota_usage_events(
    id text primary key,organization_id bigint not null references openstead.organizations(id) on delete cascade,
    project_ref text not null,metric text not null,quantity bigint not null check(quantity>=0),
    occurred_at timestamptz not null,created_at timestamptz not null default now())`
  await tx`create table if not exists openstead.quota_samples(
    project_ref text not null references openstead.projects(ref) on delete cascade,
    metric text not null,quantity bigint not null check(quantity>=0),period_start timestamptz not null,
    sampled_at timestamptz not null default now(),primary key(project_ref,metric))`
  await tx`create index if not exists quota_events_org_period on openstead.quota_usage_events(organization_id,occurred_at)`
  await tx`create table if not exists openstead.quota_sample_history(
    project_ref text not null references openstead.projects(ref) on delete cascade,
    metric text not null,quantity bigint not null check(quantity>=0),bucket timestamptz not null,
    primary key(project_ref,metric,bucket))`
  await tx`create table if not exists openstead.quota_alerts(
    organization_id bigint not null references openstead.organizations(id) on delete cascade,
    metric text not null,period_start timestamptz not null,threshold integer not null,
    created_at timestamptz not null default now(),primary key(organization_id,metric,period_start,threshold))`
}
