import type { TransactionSql } from 'postgres'
export async function migrateProjects(tx: TransactionSql) {
  await tx`create table if not exists openstead.project_connections(project_ref text primary key references openstead.projects(ref) on delete cascade,config jsonb not null,port integer,session_port integer,certificate text)`
  await tx`alter table openstead.project_connections add column if not exists session_port integer,add column if not exists credential_revision text,add column if not exists adapter_version integer not null default 0,add column if not exists applied boolean not null default false`
  await tx`alter table openstead.projects add column if not exists id bigint generated always as identity unique`
  await tx`alter table openstead.projects add column if not exists region text not null default 'local'`
  await tx`alter table openstead.projects add column if not exists updated_at timestamptz not null default now()`
  await tx`alter table openstead.projects add column if not exists created_by uuid references auth.users(id) on delete set null`
  await tx`alter table openstead.projects add column if not exists runtime_secrets text`
  await tx`alter table openstead.projects add column if not exists db_port integer`
  await tx`alter table openstead.projects add column if not exists rest_port integer`
  await tx`alter table openstead.projects add column if not exists initialization_error text`
  await tx`alter table openstead.projects add column if not exists initial_sql_applied boolean not null default false`
  await tx`alter table openstead.projects add column if not exists provisioning_step text not null default 'Queued'`
  await tx`alter table openstead.projects add column if not exists paused_at timestamptz`
  await tx`create table if not exists openstead.project_lifecycle_jobs(id uuid primary key default gen_random_uuid(),project_ref text not null references openstead.projects(ref) on delete cascade,action text not null check(action in ('pause','resume','restart','delete')),previous_status text not null,actor_id uuid references auth.users(id) on delete set null,status text not null default 'pending' check(status in ('pending','succeeded','failed')),created_at timestamptz not null default now(),finished_at timestamptz)`
  await tx`create unique index if not exists project_one_pending_job on openstead.project_lifecycle_jobs(project_ref) where status='pending'`
  await tx`create table if not exists openstead.project_api_metrics(project_ref text not null references openstead.projects(ref) on delete cascade,bucket timestamptz not null,ok_count bigint not null default 0,warning_count bigint not null default 0,error_count bigint not null default 0,primary key(project_ref,bucket))`
  await tx`create table if not exists openstead.project_api_config(project_ref text primary key references openstead.projects(ref) on delete cascade,desired jsonb not null,applied jsonb,last_error text,reconciled_at timestamptz)`
  await tx`create table if not exists openstead.project_resource_metrics(project_ref text not null references openstead.projects(ref) on delete cascade,sampled_at timestamptz not null,cpu_percent double precision not null,ram_percent double precision not null,database_bytes bigint not null,connections integer not null,primary key(project_ref,sampled_at))`
  await tx`alter table openstead.projects add column if not exists compute_size text not null default 'nano' check(compute_size in ('nano','micro'))`
  await tx`create table if not exists openstead.project_compute_jobs(id uuid primary key default gen_random_uuid(),project_ref text not null references openstead.projects(ref) on delete cascade,previous_size text not null,target_size text not null,actor_id uuid references auth.users(id) on delete set null,status text not null default 'pending' check(status in ('pending','succeeded','failed')),error text,created_at timestamptz not null default now(),finished_at timestamptz)`
  await tx`create unique index if not exists compute_one_pending_job on openstead.project_compute_jobs(project_ref) where status='pending'`
  await tx`create table if not exists openstead.project_disks(project_ref text primary key references openstead.projects(ref) on delete cascade,volume_id text not null,size_gb integer not null check(size_gb between 1 and 4),last_modified_at timestamptz)`
  await tx`create table if not exists openstead.project_disk_jobs(id uuid primary key default gen_random_uuid(),project_ref text not null references openstead.projects(ref) on delete cascade,target_size integer not null check(target_size between 1 and 4),actor_id uuid references auth.users(id) on delete set null,status text not null default 'pending' check(status in ('pending','succeeded','failed')),error text,created_at timestamptz not null default now(),finished_at timestamptz)`
  await tx`create unique index if not exists disk_one_pending_job on openstead.project_disk_jobs(project_ref) where status='pending'`
  await tx`alter table openstead.project_resource_metrics add column if not exists disk_capacity bigint,add column if not exists disk_system bigint,add column if not exists disk_wal bigint`
  await tx`create table if not exists openstead.project_replicas(identifier text primary key,project_ref text not null references openstead.projects(ref) on delete cascade,status text not null default 'COMING_UP',operation text check(operation in ('create','restart','delete')),region text not null default 'local',db_port integer,rest_port integer,disk_size integer not null check(disk_size between 1 and 4),volume_id text,error text,actor_id uuid references auth.users(id) on delete set null,created_at timestamptz not null default now(),updated_at timestamptz not null default now())`
  await tx`create index if not exists replica_project_idx on openstead.project_replicas(project_ref)`
  await tx`create table if not exists openstead.replica_lag_samples(identifier text not null references openstead.project_replicas(identifier) on delete cascade,sampled_at timestamptz not null default now(),lag_seconds double precision,lag_bytes bigint,primary key(identifier,sampled_at))`
  await tx`alter table openstead.projects add column if not exists high_availability boolean not null default false,add column if not exists ha_admin_port integer`
  await tx`create index if not exists project_organization_idx on openstead.projects(organization_id)`
}
