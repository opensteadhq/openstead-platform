# Isolated Render compatibility proof

This environment tests managed PostgreSQL 17 with standard PostgreSQL connections, a separate Auth service, PostgREST and a database bootstrap/acceptance service. It uses synthetic accounts and records only. Its schema and roles are prefixed for this proof. No production runtime configuration is changed.

The service runs signup, password login, REST inserts and reads, cross-user RLS denial, invalid JWT rejection and service-role ownership checks automatically. Public endpoints expose only readiness and aggregate results. A successful result is not approval for a production migration.

Managed PostgreSQL replaces host Docker database provisioning in this experiment. The service role owns the test tables rather than using the BYPASSRLS attribute. FORCE ROW LEVEL SECURITY, arbitrary customer DDL, replication, unsupported extensions, storage, customer code isolation and full backup restoration remain separate acceptance requirements.

Blueprint resources have fixed test names and auto-deploys are off. The database is an existing free test instance with an expiry. Three Starter services have recurring charges until suspended or removed. Review the Render plan before deployment.
