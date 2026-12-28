import type postgres from 'postgres'

export async function migrateDeploy(tx: postgres.TransactionSql) {
  await tx`create table if not exists openstead.deploy_applications (
    id uuid primary key default gen_random_uuid(),
    organization_id bigint not null references openstead.organizations(id) on delete cascade,
    authorization_id bigint references openstead.github_authorizations(id) on delete set null,
    installation_id bigint not null, repository_id bigint not null, repository text not null,
    name text not null, branch text not null, framework text not null,
    build_command text not null, start_command text not null,
    github_connected boolean not null default true,
    created_at timestamptz not null default now(),
    unique(organization_id,name)
  )`
  await tx`create table if not exists openstead.deploy_releases (
    id uuid primary key default gen_random_uuid(),
    application_id uuid not null references openstead.deploy_applications(id) on delete cascade,
    commit_sha text not null, environment text not null check(environment in ('Production','Preview')),
    status text not null default 'Queued' check(status in ('Queued','Building','Ready','Failed','Canceled')),
    delivery_id uuid, created_at timestamptz not null default now(),
    unique(application_id, delivery_id)
  )`
}
