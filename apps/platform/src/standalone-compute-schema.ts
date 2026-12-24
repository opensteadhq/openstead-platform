import type postgres from 'postgres'
export async function migrateStandaloneCompute(tx: postgres.TransactionSql) {
  await tx`create table if not exists openstead.compute_uploads(id uuid primary key,project_ref text not null references openstead.projects(ref) on delete cascade,user_id uuid not null references auth.users(id) on delete cascade,name text not null,token_hash text unique not null,expires_at timestamptz not null,source jsonb,consumed_at timestamptz)`
  await tx`create table if not exists openstead.compute_instances(id uuid primary key,project_ref text not null references openstead.projects(ref) on delete cascade,name text not null,spec jsonb not null,source jsonb not null,state text not null check(state in ('building','active','failed','deleting')),generation uuid not null,active_generation uuid,active_spec jsonb,containers jsonb not null default '[]',error text,created_at timestamptz not null default now(),updated_at timestamptz not null default now(),unique(project_ref,name))`
  await tx`alter table openstead.compute_instances add column if not exists secret_fingerprint text`
}
