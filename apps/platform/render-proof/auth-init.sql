-- Compatibility environment only. Preserve the migration ledger when setting
-- the Auth connection search path after the first isolated deployment.
create schema if not exists auth;
do $$ begin
  if to_regclass('public.schema_migrations') is not null then
    create table if not exists auth.schema_migrations(version varchar(255) primary key);
    insert into auth.schema_migrations(version)
      select version from public.schema_migrations on conflict do nothing;
  end if;
end $$;
alter role current_user set search_path = auth, public;
