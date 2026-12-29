# Isolated Render compatibility proof

This environment tests managed PostgreSQL 17 using native PostgreSQL connections, separate Auth and PostgREST services, the pinned Openstead Storage and Edge Runtime forks, and an acceptance service. It uses synthetic accounts and records. Production runtime configuration is not changed.

The acceptance service verifies signup and login, REST CRUD, per-user row security, rejected ownership forgery, invalid JWT rejection, service-table ownership without BYPASSRLS, a separate native PostgreSQL LOGIN role, notification delivery, and PostgreSQL dump/restore with its RLS policy. Storage checks exercise private file upload/download, cross-user denial and cleanup. The persistence fixture is retained for a service redeployment and removed when the next test recovers it. Edge checks invoke a user worker and verify that the supplied test environment excludes database and signing secrets.

`/health` indicates the acceptance service has initialized its database connection and schema. `/acceptance` reports the aggregate test result. A service being healthy does not imply every acceptance test passed. The persistence result must be correlated with an actual intervening Storage deployment. A successful test is not a production migration approval.

Managed PostgreSQL provides the standard database endpoint. Service roles in this proof own their test tables instead of having BYPASSRLS. FORCE ROW LEVEL SECURITY, arbitrary customer DDL and extensions, logical replication, production R2 configuration, complete project recovery and customer-code isolation remain separate release requirements. The Edge proof does not exercise ONNX inference.

Auto-deployment is disabled. The database is a separate free test instance with an expiry. Paid test services and a persistent disk incur charges while retained. Secrets are generated and supplied by Render and are not committed.
