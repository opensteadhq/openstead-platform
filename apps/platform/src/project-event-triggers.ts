import postgres from 'postgres'

export const EVENT_TRIGGER_MANAGEMENT_SQL = `
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_namespace n JOIN pg_roles r ON r.oid=n.nspowner WHERE n.nspname='openstead_management' AND r.rolname<>'openstead_admin') THEN
  RAISE EXCEPTION 'The managed database namespace is occupied';
 END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS openstead_management;
REVOKE ALL ON SCHEMA openstead_management FROM PUBLIC,postgres;
GRANT USAGE ON SCHEMA openstead_management TO postgres;
CREATE OR REPLACE FUNCTION openstead_management.manage_event_trigger(operation jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog SET event_triggers = off AS $$
DECLARE
 trigger_name text := operation->>'name';
 kind text := operation->>'kind';
 event_name text := operation->>'event';
 function_schema text := operation->>'schema';
 function_name text := operation->>'function';
 tags text;
 enabled text;
BEGIN
 IF session_user <> 'postgres' OR trigger_name IS NULL OR octet_length(trigger_name)>63 THEN
  RAISE EXCEPTION 'Event trigger management is restricted to the project owner';
 END IF;
 IF EXISTS(SELECT 1 FROM pg_event_trigger e JOIN pg_proc p ON p.oid=e.evtfoid JOIN pg_roles r ON r.oid=p.proowner WHERE e.evtname=trigger_name AND r.rolname<>'postgres') THEN
  RAISE EXCEPTION 'Managed event triggers cannot be changed';
 END IF;
 IF kind='create' THEN
  IF event_name NOT IN ('ddl_command_start','ddl_command_end','sql_drop','table_rewrite') THEN RAISE EXCEPTION 'Unsupported event'; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner WHERE n.nspname=function_schema AND p.proname=function_name AND p.pronargs=0 AND p.prorettype='event_trigger'::regtype AND r.rolname='postgres') THEN
   RAISE EXCEPTION 'Select an event trigger function owned by the project owner';
  END IF;
  SELECT string_agg(format('%L',value),',') INTO tags FROM jsonb_array_elements_text(coalesce(operation->'tags','[]'::jsonb));
  EXECUTE format('CREATE EVENT TRIGGER %I ON %s %s EXECUTE FUNCTION %I.%I()',trigger_name,event_name,CASE WHEN tags IS NULL THEN '' ELSE 'WHEN TAG IN ('||tags||')' END,function_schema,function_name);
 ELSIF kind='drop' THEN
  IF coalesce((operation->>'missing')::boolean,false) THEN EXECUTE format('DROP EVENT TRIGGER IF EXISTS %I',trigger_name);
  ELSE EXECUTE format('DROP EVENT TRIGGER %I',trigger_name); END IF;
 ELSIF kind='alter' THEN
  enabled := CASE operation->>'enabled' WHEN 'D' THEN 'DISABLE' WHEN 'O' THEN 'ENABLE' WHEN 'A' THEN 'ENABLE ALWAYS' WHEN 'R' THEN 'ENABLE REPLICA' END;
  IF enabled IS NULL THEN RAISE EXCEPTION 'Unsupported event trigger mode'; END IF;
  EXECUTE format('ALTER EVENT TRIGGER %I %s',trigger_name,enabled);
 ELSE RAISE EXCEPTION 'Unsupported event trigger operation'; END IF;
END $$;
REVOKE ALL ON FUNCTION openstead_management.manage_event_trigger(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION openstead_management.manage_event_trigger(jsonb) TO postgres;
ALTER ROLE openstead_admin SET event_triggers = off;
`

export async function ensureEventTriggerManagement(port: number, password: string) {
  const db = postgres({
    host: '127.0.0.1',
    port,
    username: 'openstead_admin',
    password,
    database: 'postgres',
    max: 1,
    connect_timeout: 3,
    connection: { event_triggers: 'off', statement_timeout: 5000, lock_timeout: 3000 },
  })
  try {
    await db.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(4182801)`
      await tx.unsafe(EVENT_TRIGGER_MANAGEMENT_SQL)
    })
  } finally {
    await db.end()
  }
}
