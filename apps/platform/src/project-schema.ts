import type { TransactionSql } from 'postgres'
export async function migrateProjects(tx: TransactionSql) {
  await tx`create table if not exists openstead.project_addon_terms(
    id bigint generated always as identity primary key,
    project_ref text not null references openstead.projects(ref) on delete cascade,
    organization_id bigint not null references openstead.organizations(id) on delete cascade,
    subscription_id text not null, addon text not null, resource text not null,
    actor_id uuid not null, monthly_cents integer not null check(monthly_cents>0),
    accepted_at timestamptz not null default now(), last_sample timestamptz,
    unique(project_ref,addon,resource))`
  await tx`create table if not exists openstead.public_postgres_ports(project_ref text primary key references openstead.projects(ref) on delete cascade,port integer not null unique check(port between 1024 and 65535))`
  await tx`create table if not exists openstead.project_log_drains(token uuid primary key default gen_random_uuid(),project_ref text not null references openstead.projects(ref) on delete cascade,name text not null,description text not null,config_encrypted text not null,created_at timestamptz not null default now(),cursor_time bigint not null default 0,cursor_id text not null default '',attempts integer not null default 0,next_attempt timestamptz not null default now(),last_error text)`
  await tx`create table if not exists openstead.advisor_exceptions(id uuid primary key default gen_random_uuid(),project_ref text not null references openstead.projects(ref) on delete cascade,lint_category text,lint_name text,lint_metadata jsonb,assigned_to uuid,last_updated_by uuid not null references auth.users(id),is_disabled boolean not null,note text,inserted_at timestamptz not null default now())`
  await tx`create table if not exists openstead.edge_functions(id uuid primary key,project_ref text not null references openstead.projects(ref) on delete cascade,slug text not null,name text not null,version integer not null default 1,status text not null default 'ACTIVE',verify_jwt boolean not null default true,entrypoint_path text not null,import_map_path text,active_deployment uuid,created_at timestamptz not null default now(),updated_at timestamptz not null default now(),unique(project_ref,slug))`
  await tx`create table if not exists openstead.edge_deployments(id uuid primary key,function_id uuid not null references openstead.edge_functions(id) on delete cascade,version integer not null,source jsonb not null,entrypoint_path text not null,source_sha256 text not null,port integer,created_at timestamptz not null default now(),unique(function_id,version))`

  await tx`alter table openstead.projects add column if not exists storage_advanced boolean not null default false,add column if not exists realtime_config jsonb not null default '{}',add column if not exists realtime_port integer,add column if not exists edge_port integer`
  await tx`create table if not exists openstead.project_storage_metrics(project_ref text not null references openstead.projects(ref) on delete cascade,bucket timestamptz not null,requests bigint not null default 0,egress_bytes bigint not null default 0,errors bigint not null default 0,transformations bigint not null default 0,primary key(project_ref,bucket))`
  await tx`alter table openstead.projects add column if not exists storage_port integer,add column if not exists storage_admin_port integer`
  await tx`create table if not exists openstead.project_third_party_auth(id uuid primary key,project_ref text not null references openstead.projects(ref) on delete cascade,type text not null,oidc_issuer_url text,jwks_url text,custom_jwks jsonb,resolved_jwks jsonb not null,inserted_at timestamptz not null default now(),updated_at timestamptz not null default now(),resolved_at timestamptz not null default now())`
  await tx`create table if not exists openstead.project_backups(id bigint generated always as identity primary key,project_ref text not null references openstead.projects(ref) on delete cascade,storage_key uuid not null default gen_random_uuid() unique,status text not null default 'PENDING' check(status in ('PENDING','COMPLETED','FAILED','REMOVED')),kind text not null default 'scheduled' check(kind in ('scheduled','manual')),error text,created_at timestamptz not null default now(),finished_at timestamptz)`
  await tx`create unique index if not exists backup_one_pending on openstead.project_backups(project_ref) where status='PENDING'`
  await tx`create table if not exists openstead.project_backup_restores(id uuid primary key default gen_random_uuid(),backup_id bigint references openstead.project_backups(id) on delete set null,source_ref text not null references openstead.projects(ref) on delete cascade,target_ref text not null references openstead.projects(ref) on delete cascade,status text not null default 'pending' check(status in ('pending','succeeded','failed')),phase text not null default 'queued',error text,actor_id uuid references auth.users(id) on delete set null,created_at timestamptz not null default now(),finished_at timestamptz)`
  await tx`alter table openstead.project_backup_restores alter column backup_id drop not null`
  const [backupDelete] =
    await tx`select confdeltype from pg_constraint where conname='project_backup_restores_backup_id_fkey' and conrelid='openstead.project_backup_restores'::regclass`
  if (backupDelete?.confdeltype !== 'n')
    await tx`alter table openstead.project_backup_restores drop constraint project_backup_restores_backup_id_fkey,add foreign key(backup_id) references openstead.project_backups(id) on delete set null`
  const [sourceDelete] =
    await tx`select confdeltype from pg_constraint where conname='project_backup_restores_source_ref_fkey' and conrelid='openstead.project_backup_restores'::regclass`
  if (sourceDelete?.confdeltype !== 'c')
    await tx`alter table openstead.project_backup_restores drop constraint project_backup_restores_source_ref_fkey,add foreign key(source_ref) references openstead.projects(ref) on delete cascade`
  await tx`create unique index if not exists restore_one_pending on openstead.project_backup_restores(target_ref) where status='pending'`
  await tx`create table if not exists openstead.backup_download_tickets(hash text primary key,backup_id bigint not null references openstead.project_backups(id) on delete cascade,user_id uuid not null references auth.users(id) on delete cascade,mfa_verified boolean not null,expires_at timestamptz not null)`

  await tx`create table if not exists openstead.project_pitr(project_ref text primary key references openstead.projects(ref) on delete cascade,retention_days integer not null default 7 check(retention_days in (7,14,28)),state text not null default 'disabled' check(state in ('disabled','enabling','ready','disabling','failed')),epoch uuid,error text,updated_at timestamptz not null default now())`
  await tx`create table if not exists openstead.project_pitr_epochs(id uuid primary key default gen_random_uuid(),project_ref text not null references openstead.projects(ref) on delete cascade,started_at timestamptz,archived_at timestamptz,created_at timestamptz not null default now(),ended_at timestamptz,base_complete boolean not null default false)`
  await tx`alter table openstead.project_backup_restores add column if not exists pitr_epoch uuid references openstead.project_pitr_epochs(id),add column if not exists recovery_target timestamptz`
  await tx`alter table openstead.projects add column if not exists postgres_version text not null default '17'`
  await tx`create table if not exists openstead.project_upgrade_jobs(id uuid primary key default gen_random_uuid(),project_ref text not null references openstead.projects(ref) on delete cascade,target_version text not null,status text not null default 'pending' check(status in ('pending','succeeded','failed')),progress text not null default '0_requested',error text,actor_id uuid references auth.users(id) on delete set null,created_at timestamptz not null default now(),updated_at timestamptz not null default now())`
  await tx`create unique index if not exists upgrade_one_pending_job on openstead.project_upgrade_jobs(project_ref) where status='pending'`
  await tx`create table if not exists openstead.project_upgrade_logs(id bigint generated always as identity primary key,job_id uuid not null references openstead.project_upgrade_jobs(id) on delete cascade,project_ref text not null references openstead.projects(ref) on delete cascade,event_message text not null,timestamp timestamptz not null default now())`
  await tx`create table if not exists openstead.project_connections(project_ref text primary key references openstead.projects(ref) on delete cascade,config jsonb not null,port integer,session_port integer,certificate text)`
  await tx`alter table openstead.project_connections add column if not exists session_port integer,add column if not exists credential_revision text,add column if not exists adapter_version integer not null default 0,add column if not exists applied boolean not null default false`
  await tx`alter table openstead.projects add column if not exists id bigint generated always as identity unique`
  await tx`alter table openstead.projects add column if not exists region text not null default 'local'`
  await tx`alter table openstead.projects add column if not exists updated_at timestamptz not null default now()`
  await tx`alter table openstead.projects add column if not exists created_by uuid references auth.users(id) on delete set null`
  await tx`alter table openstead.projects add column if not exists runtime_secrets text`
  await tx`alter table openstead.projects add column if not exists db_port integer`
  await tx`alter table openstead.projects add column if not exists rest_port integer`
  await tx`alter table openstead.projects add column if not exists auth_port integer`
  await tx`alter table openstead.projects add column if not exists initialization_error text`
  await tx`alter table openstead.projects add column if not exists initial_sql_applied boolean not null default false`
  await tx`alter table openstead.projects add column if not exists provisioning_step text not null default 'Queued'`
  await tx`alter table openstead.projects add column if not exists paused_at timestamptz`
  await tx`create table if not exists openstead.project_lifecycle_jobs(id uuid primary key default gen_random_uuid(),project_ref text not null references openstead.projects(ref) on delete cascade,action text not null check(action in ('pause','resume','restart','delete')),previous_status text not null,actor_id uuid references auth.users(id) on delete set null,status text not null default 'pending' check(status in ('pending','succeeded','failed')),created_at timestamptz not null default now(),finished_at timestamptz)`
  await tx`alter table openstead.project_lifecycle_jobs add column if not exists inactivity_triggered boolean not null default false`
  await tx`create table if not exists openstead.project_activity(
    project_ref text primary key references openstead.projects(ref) on delete cascade,
    last_active_at timestamptz not null default now(),
    warning_mail_id bigint references openstead.account_mail(id) on delete set null,
    warning_organization_id bigint
  )`
  await tx`alter table openstead.project_activity add column if not exists database_calls bigint`
  await tx`create unique index if not exists project_one_pending_job on openstead.project_lifecycle_jobs(project_ref) where status='pending'`
  await tx`create table if not exists openstead.project_auth_metrics(project_ref text not null references openstead.projects(ref) on delete cascade,bucket timestamptz not null,path text not null,method text not null,status integer not null,error_code text not null default '',requests bigint not null default 0,primary key(project_ref,bucket,path,method,status,error_code))`
  await tx`create table if not exists openstead.project_api_metrics(project_ref text not null references openstead.projects(ref) on delete cascade,bucket timestamptz not null,ok_count bigint not null default 0,warning_count bigint not null default 0,error_count bigint not null default 0,primary key(project_ref,bucket))`
  await tx`create table if not exists openstead.project_api_config(project_ref text primary key references openstead.projects(ref) on delete cascade,desired jsonb not null,applied jsonb,last_error text,reconciled_at timestamptz)`
  await tx`create table if not exists openstead.project_resource_metrics(project_ref text not null references openstead.projects(ref) on delete cascade,sampled_at timestamptz not null,cpu_percent double precision not null,ram_percent double precision not null,database_bytes bigint not null,connections integer not null,primary key(project_ref,sampled_at))`
  await tx`alter table openstead.projects add column if not exists compute_size text not null default 'nano' check(compute_size in ('nano','micro'))`
  await tx`create table if not exists openstead.project_compute_jobs(id uuid primary key default gen_random_uuid(),project_ref text not null references openstead.projects(ref) on delete cascade,previous_size text not null,target_size text not null,actor_id uuid references auth.users(id) on delete set null,status text not null default 'pending' check(status in ('pending','succeeded','failed')),error text,created_at timestamptz not null default now(),finished_at timestamptz)`
  await tx`create unique index if not exists compute_one_pending_job on openstead.project_compute_jobs(project_ref) where status='pending'`
  await tx`create table if not exists openstead.project_disks(project_ref text primary key references openstead.projects(ref) on delete cascade,volume_id text not null,size_gb integer not null check(size_gb between 1 and 4),last_modified_at timestamptz)`
  await tx`create table if not exists openstead.project_disk_jobs(id uuid primary key default gen_random_uuid(),project_ref text not null references openstead.projects(ref) on delete cascade,target_size integer not null check(target_size between 1 and 4),actor_id uuid references auth.users(id) on delete set null,status text not null default 'pending' check(status in ('pending','succeeded','failed')),error text,created_at timestamptz not null default now(),finished_at timestamptz)`
  await tx`create unique index if not exists disk_one_pending_job on openstead.project_disk_jobs(project_ref) where status='pending'`
  await tx`alter table openstead.project_resource_metrics add column if not exists measurements jsonb not null default '{}'::jsonb`
  await tx`alter table openstead.project_resource_metrics add column if not exists disk_capacity bigint,add column if not exists disk_system bigint,add column if not exists disk_wal bigint`
  await tx`create table if not exists openstead.project_replicas(identifier text primary key,project_ref text not null references openstead.projects(ref) on delete cascade,status text not null default 'COMING_UP',operation text check(operation in ('create','restart','delete')),region text not null default 'local',db_port integer,rest_port integer,disk_size integer not null check(disk_size between 1 and 4),volume_id text,error text,actor_id uuid references auth.users(id) on delete set null,created_at timestamptz not null default now(),updated_at timestamptz not null default now())`
  await tx`create index if not exists replica_project_idx on openstead.project_replicas(project_ref)`
  await tx`create table if not exists openstead.replica_lag_samples(identifier text not null references openstead.project_replicas(identifier) on delete cascade,sampled_at timestamptz not null default now(),lag_seconds double precision,lag_bytes bigint,primary key(identifier,sampled_at))`
  await tx`alter table openstead.projects add column if not exists high_availability boolean not null default false,add column if not exists ha_admin_port integer`
  await tx`create index if not exists project_organization_idx on openstead.projects(organization_id)`
  await tx`create table if not exists openstead.project_signing_key_rollouts(project_ref text primary key references openstead.projects(ref) on delete cascade,actor_id uuid references auth.users(id) on delete set null,action text not null,retry_at timestamptz not null default now(),created_at timestamptz not null default now())`
  await tx`create table if not exists openstead.project_branches(project_ref text primary key references openstead.projects(ref) on delete cascade,parent_project_ref text not null references openstead.projects(ref) on delete cascade,name text not null,git_branch text,persistent boolean not null default false,with_data boolean not null default false,review_requested_at timestamptz,created_at timestamptz not null default now(),updated_at timestamptz not null default now(),unique(parent_project_ref,name))`
  await tx`alter table openstead.project_branches add column if not exists baseline text`
  await tx`alter table openstead.project_branches add column if not exists github_connection_id bigint,add column if not exists github_pr_number integer`
}
