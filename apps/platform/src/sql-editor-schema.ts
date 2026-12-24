import type { TransactionSql } from 'postgres'
export async function migrateSqlEditor(tx: TransactionSql) {
  await tx`create table if not exists openstead.sql_folders (
    id uuid primary key, project_ref text not null references openstead.projects(ref) on delete cascade,
    owner_id bigint not null references openstead.profiles(id) on delete cascade,
    name text not null, parent_id uuid references openstead.sql_folders(id) on delete cascade,
    inserted_at timestamptz not null default now()
  )`
  await tx`create table if not exists openstead.sql_content (
    id uuid primary key, project_ref text not null references openstead.projects(ref) on delete cascade,
    owner_id bigint not null references openstead.profiles(id) on delete cascade,
    name text not null, description text not null default '', visibility text not null default 'user',
    content jsonb not null, folder_id uuid references openstead.sql_folders(id) on delete set null,
    favorite boolean not null default false, inserted_at timestamptz not null default now(),
    updated_at timestamptz not null default now(), last_updated_by bigint references openstead.profiles(id)
  )`
  await tx`alter table openstead.sql_content add column if not exists type text not null default 'sql'`
  await tx`create index if not exists sql_content_project_idx on openstead.sql_content(project_ref,owner_id)`
  await tx`create table if not exists openstead.sql_history (
    id uuid primary key default gen_random_uuid(), project_ref text not null references openstead.projects(ref) on delete cascade,
    user_id uuid not null references auth.users(id) on delete cascade, query text not null,
    status text not null, duration_ms integer not null, inserted_at timestamptz not null default now()
  )`
  await tx`create index if not exists sql_history_user_idx on openstead.sql_history(project_ref,user_id,inserted_at desc)`
}
