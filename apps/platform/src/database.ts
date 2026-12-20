import postgres from 'postgres'
import { config } from './config.ts'

export const sql = postgres(config.DATABASE_URL, { max: 10, connect_timeout: 5, idle_timeout: 20 })

export async function migrate() {
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(713842901)`
    await tx`create schema if not exists openstead`
    await tx`create table if not exists openstead.profiles (
      id bigint generated always as identity primary key,
      user_id uuid not null unique references auth.users(id) on delete cascade,
      username text not null, first_name text, last_name text,
      created_at timestamptz not null default now()
    )`
    await tx`create table if not exists openstead.organizations (
      id bigint generated always as identity primary key, slug text not null unique,
      name text not null, billing_email text not null,
      created_at timestamptz not null default now()
    )`
    await tx`create table if not exists openstead.memberships (
      organization_id bigint not null references openstead.organizations(id) on delete cascade,
      user_id uuid not null references auth.users(id) on delete cascade,
      role text not null check (role in ('owner','administrator','developer','readonly')),
      created_at timestamptz not null default now(), primary key(organization_id,user_id)
    )`
    await tx`create table if not exists openstead.invitations (
      id bigint generated always as identity primary key,
      organization_id bigint not null references openstead.organizations(id) on delete cascade,
      email text not null, role text not null check (role in ('owner','administrator','developer','readonly')),
      token_hash text not null unique, created_by uuid not null references auth.users(id),
      created_at timestamptz not null default now(), expires_at timestamptz not null,
      unique(organization_id,email)
    )`
    await tx`create table if not exists openstead.onboarding_surveys (
      user_id uuid not null references auth.users(id) on delete cascade,
      organization_id bigint not null references openstead.organizations(id) on delete cascade,
      answers jsonb not null, created_at timestamptz not null default now(),
      primary key(user_id,organization_id)
    )`
    await tx`create table if not exists openstead.access_tokens (
      id uuid primary key, user_id uuid not null references auth.users(id) on delete cascade,
      name text not null, token_hash text not null unique,
      expires_at timestamptz not null, created_at timestamptz not null default now()
    )`
    await tx`alter table openstead.access_tokens add column if not exists display_id bigint generated always as identity`
    await tx`alter table openstead.access_tokens add column if not exists last_used_at timestamptz`
    await tx`create table if not exists openstead.cli_sessions (
      id uuid primary key, user_id uuid not null references auth.users(id) on delete cascade,
      token_id uuid not null references openstead.access_tokens(id) on delete cascade,
      ciphertext text not null, public_key text not null, nonce text not null,
      code_hash text not null, attempts integer not null default 0,
      expires_at timestamptz not null, consumed_at timestamptz
    )`
    await tx`create table if not exists openstead.account_deletion_requests (
      user_id uuid primary key references auth.users(id) on delete cascade,
      requested_at timestamptz not null default now(),
      execute_after timestamptz not null default now() + interval '30 days'
    )`
    await tx`create table if not exists openstead.account_mail (
      id bigint generated always as identity primary key,
      recipient text not null, subject text not null, body text not null,
      created_at timestamptz not null default now(), sent_at timestamptz
    )`
    await tx`create table if not exists openstead.audit_events (
      id bigint generated always as identity primary key,
      user_id uuid references auth.users(id) on delete set null,
      organization_id bigint references openstead.organizations(id) on delete set null,
      action text not null, created_at timestamptz not null default now()
    )`
  })
}
