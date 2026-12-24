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
}
