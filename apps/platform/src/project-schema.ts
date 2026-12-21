import type { TransactionSql } from 'postgres'
export async function migrateProjects(tx: TransactionSql) {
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
  await tx`create index if not exists project_organization_idx on openstead.projects(organization_id)`
}
