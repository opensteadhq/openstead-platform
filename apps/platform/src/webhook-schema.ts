import type { TransactionSql } from 'postgres'
export async function migrateWebhooks(tx: TransactionSql) {
  await tx`create table if not exists openstead.projects (
    ref text primary key, organization_id bigint not null references openstead.organizations(id) on delete cascade,
    name text not null, status text not null default 'pending', created_at timestamptz not null default now()
  )`
  await tx`create table if not exists openstead.webhook_endpoints (
    id uuid primary key, organization_id bigint not null references openstead.organizations(id) on delete cascade,
    project_ref text references openstead.projects(ref) on delete cascade, url text not null,
    description text not null default '', enabled boolean not null default true, event_types text[] not null,
    secrets_encrypted text not null, created_by uuid references auth.users(id) on delete set null,
    created_at timestamptz not null default now()
  )`
  await tx`create table if not exists openstead.webhook_events (
    id uuid primary key, source_key text unique, organization_id bigint not null references openstead.organizations(id) on delete cascade,
    project_ref text references openstead.projects(ref) on delete cascade, type text not null,
    payload jsonb not null, created_at timestamptz not null default now()
  )`
  await tx`update openstead.webhook_events e set payload=e.payload||jsonb_build_object('organization_slug',o.slug,'project_ref',e.project_ref) from openstead.organizations o where o.id=e.organization_id and not(e.payload ? 'organization_slug')`
  await tx`create table if not exists openstead.webhook_deliveries (
    seq bigint generated always as identity unique, id uuid primary key,
    endpoint_id uuid not null references openstead.webhook_endpoints(id) on delete cascade,
    event_id uuid not null references openstead.webhook_events(id) on delete cascade,
    status text not null default 'pending', response_code integer not null default 0,
    response_headers jsonb not null default '{}', response_body text,
    error_message text, attempts integer not null default 0, replay_count integer not null default 0,
    attempt_timestamp timestamptz not null default now(), next_attempt_at timestamptz not null default now(),
    unique(endpoint_id,event_id)
  )`
  await tx`create index if not exists webhook_delivery_endpoint_seq_idx on openstead.webhook_deliveries(endpoint_id,seq desc)`
  await tx`create index if not exists webhook_events_org_date_idx on openstead.webhook_events(organization_id,created_at)`
  await tx`create table if not exists openstead.webhook_manual_actions (
    endpoint_id uuid not null references openstead.webhook_endpoints(id) on delete cascade,
    created_at timestamptz not null default now()
  )`
  await tx`alter table openstead.audit_events add column if not exists details jsonb not null default '{}'`
  await tx`create or replace function openstead.emit_audit_webhook() returns trigger language plpgsql as $$
    declare event_type text;
    begin
      event_type := case NEW.action
        when 'organization.invitation.sent' then 'v1.organization.member.invitation.created'
        when 'organization.invitation.cancelled' then 'v1.organization.member.invitation.canceled'
        when 'organization.invitation.accepted' then 'v1.organization.member.added'
        when 'organization.member_removed' then 'v1.organization.member.removed'
        when 'organization.owner_promoted' then 'v1.organization.member.role.updated'
        when 'organization.member_role_updated' then 'v1.organization.member.role.updated'
        else null end;
      if event_type is not null and NEW.organization_id is not null then
        insert into openstead.webhook_events(id,source_key,organization_id,type,payload)
          values(gen_random_uuid(),'audit:'||NEW.id,NEW.organization_id,event_type,
            jsonb_build_object('organization_id',NEW.organization_id,'organization_slug',(select slug from openstead.organizations where id=NEW.organization_id),'project_ref',null,'actor_id',NEW.user_id,'audit_id',NEW.id)||NEW.details)
          on conflict(source_key) do nothing;
      end if;
      return NEW;
    end $$`
  await tx`drop trigger if exists audit_webhook_event on openstead.audit_events`
  await tx`create trigger audit_webhook_event after insert on openstead.audit_events for each row execute function openstead.emit_audit_webhook()`
}
