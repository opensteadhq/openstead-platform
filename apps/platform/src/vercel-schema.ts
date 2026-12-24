import type postgres from 'postgres'
export async function migrateVercel(tx: postgres.TransactionSql) {
  await tx`create table if not exists openstead.vercel_installations(id uuid primary key default gen_random_uuid(),organization_id bigint not null references openstead.organizations(id) on delete cascade,configuration_id text not null unique,team_id text,owner_id text not null,added_by uuid references auth.users(id) on delete set null,created_at timestamptz not null default now())`
  await tx`create table if not exists openstead.vercel_connections(id uuid primary key default gen_random_uuid(),installation_id uuid not null references openstead.vercel_installations(id) on delete cascade,project_ref text not null references openstead.projects(ref) on delete cascade,foreign_project_id text not null,metadata jsonb not null,env_sync_targets jsonb not null default '["production"]',public_env_var_prefix text not null default 'NEXT_PUBLIC_',created_at timestamptz not null default now(),updated_at timestamptz not null default now(),unique(installation_id,foreign_project_id))`
  await tx`alter table openstead.vercel_connections add column if not exists api_key_id uuid`
  await tx`create table if not exists openstead.vercel_webhook_deliveries(id text primary key,received_at timestamptz not null default now())`
}
