import { createHmac } from 'node:crypto'
import type { Sql } from 'postgres'

export async function configurePoolAuthentication(db: Sql, administratorPassword: string) {
  const password = createHmac('sha256', administratorPassword)
    .update('openstead-pooler-auth-v1')
    .digest('base64url')
  await db.begin(async (tx) => {
    await tx`do $$ begin
      if exists(select 1 from pg_namespace n join pg_roles r on r.oid=n.nspowner where n.nspname='openstead_management' and r.rolname<>'openstead_admin') then
        raise exception 'The managed database namespace is occupied';
      end if;
      if exists(select 1 from pg_roles r join pg_auth_members m on m.roleid=r.oid join pg_roles member on member.oid=m.member where r.rolname='openstead_pooler' and member.rolname<>'openstead_admin') then
        raise exception 'The managed pooler role is occupied';
      end if;
      if not exists(select 1 from pg_roles where rolname='openstead_pooler') then create role openstead_pooler; end if;
    end $$`
    const [statement] =
      await tx`select format('alter role openstead_pooler login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls password %L',${password}::text) as query`
    await tx.unsafe(statement.query)
    await tx`create schema if not exists openstead_management`
    await tx`revoke all on schema openstead_management from public`
    await tx`grant connect on database postgres to openstead_pooler`
    await tx`grant usage on schema openstead_management to openstead_pooler`
    await tx`create or replace function openstead_management.lookup_pool_user(requested_user text)
      returns table(username text,password text) language sql security definer
      set search_path=pg_catalog set event_triggers=off as $$
      select rolname::text,rolpassword::text from pg_authid
      where rolname=requested_user and rolcanlogin and not rolsuper
      and rolname not like 'openstead_%' and rolpassword is not null
      and (rolvaliduntil is null or rolvaliduntil>now())
    $$`
    await tx`revoke all on function openstead_management.lookup_pool_user(text) from public,postgres`
    await tx`grant execute on function openstead_management.lookup_pool_user(text) to openstead_pooler`
  })
  return password
}
