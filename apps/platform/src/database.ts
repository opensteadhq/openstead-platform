import { migrateExperience } from './experience-schema.ts'
import { migrateServiceWorkers } from './service-worker-schema.ts'
import { migrateBilling } from './billing-schema.ts'
import { migratePipelines } from './project-pipeline-schema.ts'
import { migrateMarketplace } from './marketplace-schema.ts'
import { migrateStandaloneCompute } from './standalone-compute-schema.ts'
import { migrateGitHub } from './github-schema.ts'
import { migrateVercel } from './vercel-schema.ts'
import { migrateSqlEditor } from './sql-editor-schema.ts'
import { migrateProjects } from './project-schema.ts'
import { migrateWebhooks } from './webhook-schema.ts'
import postgres from 'postgres'
import { config } from './config.ts'
import { migrateOAuth } from './oauth-schema.ts'

export const sql = postgres(config.DATABASE_URL, {
  max: 10,
  connect_timeout: 5,
  idle_timeout: 20,
})

export async function migrate() {
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(713842901)`
    // Match Auth's email-identity feature for verified passwords set before it was enabled.
    const repaired = await tx<{ user_id: string }[]>`
      insert into auth.identities(id,user_id,provider_id,provider,identity_data,created_at,updated_at)
      select gen_random_uuid(),u.id,u.id::text,'email',
        jsonb_build_object('sub',u.id::text,'email',u.email,'email_verified',true,'phone_verified',false),now(),now()
      from auth.users u where coalesce(u.encrypted_password,'')<>''
        and u.email_confirmed_at is not null and u.deleted_at is null
        and not coalesce(u.is_sso_user,false) and not coalesce(u.is_anonymous,false)
        and not exists(select 1 from auth.identities i where i.user_id=u.id and i.provider='email')
      on conflict(provider_id,provider) do nothing returning user_id`
    for (const user of repaired)
      await tx`update auth.users set raw_app_meta_data=jsonb_set(coalesce(raw_app_meta_data,'{}'::jsonb),'{providers}',
        (select jsonb_agg(distinct provider order by provider) from auth.identities where user_id=${user.user_id})) where id=${user.user_id}`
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
    await tx`alter table openstead.organizations add column if not exists mfa_enforced boolean not null default false`
    await tx`alter table openstead.organizations add column if not exists opt_in_tags text[] not null default '{}'`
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
    await tx`alter table openstead.access_tokens add column if not exists cli_mfa_session_id uuid`
    await tx`alter table openstead.access_tokens add column if not exists cli_org_id bigint, add column if not exists cli_permissions text[]`
    await tx`alter table openstead.access_tokens alter column expires_at drop not null`
    await tx`alter table openstead.access_tokens add column if not exists display_id bigint generated always as identity`
    await tx`alter table openstead.access_tokens add column if not exists last_used_at timestamptz`
    await tx`create table if not exists openstead.scoped_access_tokens (
      id uuid primary key, user_id uuid not null references auth.users(id) on delete cascade,
      name text not null, token_hash text not null unique, token_alias text not null,
      permissions text[] not null, organization_ids bigint[], project_refs text[],
      expires_at timestamptz, created_at timestamptz not null default now(), last_used_at timestamptz
    )`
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
    await tx`alter table openstead.audit_events add column if not exists method text not null default ''`
    await tx`alter table openstead.audit_events add column if not exists route text not null default ''`
    await tx`alter table openstead.audit_events add column if not exists status integer not null default 200`
    await tx`create index if not exists audit_events_org_date_idx on openstead.audit_events(organization_id,created_at desc,id desc)`
    await tx`create index if not exists audit_events_user_date_idx on openstead.audit_events(user_id,created_at desc,id desc)`
    await tx`create table if not exists openstead.audit_drains (
      id integer generated always as identity primary key,
      organization_id bigint not null references openstead.organizations(id) on delete cascade,
      token uuid not null unique, name text not null, description text not null default '',
      config_encrypted text not null, created_at timestamptz not null default now(),
      unique(organization_id,name)
    )`
    await tx`create table if not exists openstead.audit_drain_deliveries (
      drain_id integer not null references openstead.audit_drains(id) on delete cascade,
      event_id bigint not null references openstead.audit_events(id) on delete cascade,
      attempts integer not null default 0, next_attempt_at timestamptz not null default now(),
      delivered_at timestamptz, last_error text, primary key(drain_id,event_id)
    )`
    await tx`create index if not exists audit_drain_pending_idx on openstead.audit_drain_deliveries(drain_id,next_attempt_at) where delivered_at is null`
    await migrateOAuth(tx)
    await migrateWebhooks(tx)
    await migrateProjects(tx)
    await migratePipelines(tx)
    await migrateGitHub(tx)
    await migrateVercel(tx)
    await migrateMarketplace(tx)
    await migrateStandaloneCompute(tx)
    await migrateSqlEditor(tx)
    await migrateBilling(tx)
    await migrateServiceWorkers(tx)
    await migrateExperience(tx)
  })
}
