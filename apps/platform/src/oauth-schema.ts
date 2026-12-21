import type { TransactionSql } from 'postgres'

export async function migrateOAuth(tx: TransactionSql) {
  await tx`create table if not exists openstead.oauth_apps (
    id uuid primary key, organization_id bigint not null references openstead.organizations(id) on delete cascade,
    client_id text not null unique, name text not null, website text not null, icon text,
    redirect_uris text[] not null, scopes text[] not null,
    created_at timestamptz not null default now()
  )`
  await tx`create table if not exists openstead.oauth_client_secrets (
    id uuid primary key, app_id uuid not null references openstead.oauth_apps(id) on delete cascade,
    secret_hash text not null unique, alias text not null,
    created_by uuid references auth.users(id) on delete set null,
    created_at timestamptz not null default now(), last_used_at timestamptz
  )`
  await tx`create table if not exists openstead.oauth_grants (
    id uuid primary key, app_id uuid not null references openstead.oauth_apps(id) on delete cascade,
    organization_id bigint not null references openstead.organizations(id) on delete cascade,
    user_id uuid not null references auth.users(id) on delete cascade,
    scopes text[] not null, approved_at timestamptz not null default now(), unique(app_id,organization_id)
  )`
  await tx`create table if not exists openstead.oauth_requests (
    id uuid primary key, app_id uuid not null references openstead.oauth_apps(id) on delete cascade,
    user_id uuid references auth.users(id) on delete cascade,
    redirect_uri text not null, state text not null, scopes text[] not null, code_challenge text not null,
    expires_at timestamptz not null default now() + interval '10 minutes',
    approved_at timestamptz, denied_at timestamptz,
    grant_id uuid references openstead.oauth_grants(id) on delete cascade,
    code_hash text unique, code_expires_at timestamptz, consumed_at timestamptz
  )`
  await tx`create table if not exists openstead.oauth_tokens (
    id uuid primary key, grant_id uuid not null references openstead.oauth_grants(id) on delete cascade,
    family_id uuid not null, scopes text[] not null,
    access_hash text not null unique, refresh_hash text not null unique,
    access_expires_at timestamptz not null default now() + interval '1 hour',
    refresh_expires_at timestamptz not null default now() + interval '30 days',
    revoked_at timestamptz, created_at timestamptz not null default now()
  )`
}
