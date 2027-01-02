import type postgres from 'postgres'
export async function migrateBilling(tx: postgres.TransactionSql) {
  await tx`create table if not exists openstead.pro_campaigns(
    hash text primary key,cents integer not null check(cents>0),max_claims integer not null check(max_claims>0),
    valid_days integer not null check(valid_days>0),closes timestamptz not null)`
  await tx`create table if not exists openstead.pro_claims(
    hash text not null references openstead.pro_campaigns(hash),org bigint unique not null,
    uid uuid unique not null,customer text primary key,expires timestamptz not null)`
  await tx`create table if not exists openstead.pro_uses(
    customer text references openstead.pro_claims(customer),invoice text,cents integer not null check(cents>0),paid_cents integer check(paid_cents between 0 and cents),paid_invoice text unique,primary key(customer,invoice))`
  await tx`create table if not exists openstead.billing_accounts(
    organization_id bigint primary key references openstead.organizations(id) on delete cascade,
    stripe_customer_id text unique, subscription_id text unique,
    plan text not null default 'free', subscription_status text,
    billing_name text not null default '', address jsonb, tax_id jsonb,
    additional_emails text[] not null default '{}',
    indirect_tax_registration_declaration text, spend_cap boolean not null default true,
    updated_at timestamptz not null default now())`
  await tx`alter table openstead.billing_accounts add column if not exists overage_enabled boolean not null default false`
  await tx`alter table openstead.billing_accounts add column if not exists overage_enabled_at timestamptz`
  await tx`update openstead.billing_accounts set overage_enabled_at=now() where overage_enabled and overage_enabled_at is null`
  await tx`create table if not exists openstead.usage_overage_charges(
    organization_id bigint not null references openstead.organizations(id),
    period_start timestamptz not null,
    period_end timestamptz not null,
    metric text not null,
    amount_usd numeric not null default 0,
    primary key(organization_id,period_start,metric))`
  await tx`create table if not exists openstead.usage_overage_samples(
    organization_id bigint not null references openstead.organizations(id) on delete cascade,
    bucket timestamptz not null,
    primary key(organization_id,bucket))`
  await tx`create table if not exists openstead.usage_overage_invoices(
    organization_id bigint not null references openstead.organizations(id),
    period_start timestamptz not null,
    stripe_invoice_id text unique,
    primary key(organization_id,period_start))`
  await tx`create table if not exists openstead.billing_account_attempts(id bigint generated always as identity primary key,user_id uuid not null references auth.users(id) on delete cascade,created_at timestamptz not null default now())`
  await tx`create index if not exists billing_account_attempts_recent on openstead.billing_account_attempts(user_id,created_at)`
  await tx`create table if not exists openstead.billing_attempts(id bigint generated always as identity primary key,organization_id bigint not null references openstead.organizations(id) on delete cascade,action text not null,created_at timestamptz not null default now())`
  await tx`create index if not exists billing_attempts_recent on openstead.billing_attempts(organization_id,action,created_at)`
  await tx`create table if not exists openstead.billing_events(
    id text primary key, type text not null, processed_at timestamptz not null default now())`
  await tx`create table if not exists openstead.billing_credit_orders(
    id uuid primary key, organization_id bigint not null references openstead.organizations(id),
    amount_cents integer not null check(amount_cents>0), total_cents integer not null,
    payment_intent_id text unique, balance_transaction_id text unique,
    refunded_cents integer not null default 0, status text not null default 'pending',
    tax_calculation_id text, created_at timestamptz not null default now())`
  await tx`alter table openstead.billing_credit_orders add column if not exists x_email_hash text`
  await tx`alter table openstead.billing_credit_orders add column if not exists tax_transaction_id text`
  await tx`alter table openstead.billing_credit_orders add column if not exists refund_id text`
  await tx`alter table openstead.billing_credit_orders add column if not exists credits_refunded_cents integer not null default 0`
  await tx`create table if not exists openstead.billing_credit_codes(
    code_hash text primary key, amount_cents integer not null check(amount_cents>0),
    expires_at timestamptz not null, organization_id bigint references openstead.organizations(id),
    redeemed_by bigint references openstead.organizations(id), balance_transaction_id text)`
  await tx`alter table openstead.billing_credit_codes alter column expires_at drop not null`
  await tx`alter table openstead.billing_credit_codes add column if not exists is_public boolean not null default false`
  await tx`create table if not exists openstead.billing_credit_code_redemptions(
    code_hash text not null references openstead.billing_credit_codes(code_hash),
    user_id uuid not null,
    organization_id bigint not null references openstead.organizations(id),
    balance_transaction_id text not null unique,
    redeemed_at timestamptz not null default now(),
    primary key(code_hash, organization_id),
    unique(code_hash, user_id))`
}
