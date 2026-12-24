import type postgres from 'postgres'
export async function migratePipelines(tx: postgres.TransactionSql) {
  await tx`create table if not exists openstead.pipeline_sources(
    id bigint generated always as identity primary key,
    project_ref text not null unique references openstead.projects(ref) on delete cascade,
    created_at timestamptz not null default now())`
  await tx`create table if not exists openstead.pipelines(
    id text primary key, project_ref text not null references openstead.projects(ref) on delete cascade,
    source_id bigint not null references openstead.pipeline_sources(id) on delete cascade,
    destination_id bigint generated always as identity unique,
    name text not null, destination_encrypted text not null, config jsonb not null,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now())`
  await tx`alter table openstead.pipelines add column if not exists desired_running boolean not null default false`
  await tx`create table if not exists openstead.pipeline_usage_cursors(pipeline_id text primary key,byte_offset bigint not null default 0)`
  await tx`create table if not exists openstead.pipeline_hour_cursors(pipeline_id text primary key,instance_start bigint not null,sampled_ms bigint not null)`
  await tx`create table if not exists openstead.pipeline_billing_accounts(organization_id bigint primary key references openstead.organizations(id) on delete cascade,stripe_customer_id text not null,enabled boolean not null default false)`
  await tx`create table if not exists openstead.pipeline_usage_events(id text primary key,organization_id bigint references openstead.organizations(id) on delete set null,project_ref text not null,pipeline_id text not null,metric text not null check(metric in ('PIPELINES_PIPELINE','PIPELINES_COPY_BACKFILL_DATA','PIPELINES_REPLICATED_DATA')),quantity bigint not null check(quantity>0),occurred_at timestamptz not null,delivered_at timestamptz,attempts integer not null default 0,next_attempt timestamptz not null default now(),last_error text)`
  await tx`alter table openstead.pipeline_usage_events alter column organization_id drop not null`
  await tx`do $$ begin
    if exists(select 1 from pg_constraint where conrelid='openstead.pipeline_usage_events'::regclass and conname='pipeline_usage_events_organization_id_fkey' and confdeltype <> 'n') then
      alter table openstead.pipeline_usage_events drop constraint pipeline_usage_events_organization_id_fkey;
      alter table openstead.pipeline_usage_events add constraint pipeline_usage_events_organization_id_fkey foreign key(organization_id) references openstead.organizations(id) on delete set null;
    end if;
    if exists(select 1 from pg_constraint where conrelid='openstead.pipeline_billing_accounts'::regclass and conname='pipeline_billing_accounts_organization_id_fkey' and confdeltype <> 'c') then
      alter table openstead.pipeline_billing_accounts drop constraint pipeline_billing_accounts_organization_id_fkey;
      alter table openstead.pipeline_billing_accounts add constraint pipeline_billing_accounts_organization_id_fkey foreign key(organization_id) references openstead.organizations(id) on delete cascade;
    end if;
  end $$`
  await tx`alter table openstead.pipeline_usage_events add column if not exists billing_customer text`
  await tx`alter table openstead.pipeline_usage_events add column if not exists billing_meter text`
  await tx`create index if not exists pipeline_usage_pending_idx on openstead.pipeline_usage_events(next_attempt) where delivered_at is null`
  await tx`create index if not exists pipeline_usage_org_idx on openstead.pipeline_usage_events(organization_id,occurred_at)`
}
