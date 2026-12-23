# Openstead migrations CLI

Development migration commands for the Openstead platform. Requires Node 26 and a running platform API. This private workspace package is not a published CLI release; local services, application deployments, schema diffing and full CLI distribution belong to the later developer tooling feature.

Build from the repository root:

```sh
pnpm --filter @openstead/cli build
```

Run the compiled entry point directly, or install the workspace package with your package manager so `openstead` is on your PATH. The examples below assume the command is installed.

```sh
export OPENSTEAD_API_URL=http://localhost:8083
# Set OPENSTEAD_ACCESS_TOKEN securely in your environment.
openstead init
openstead link --project-ref YOUR_PROJECT_REF
openstead migration new initial_schema
# Edit openstead/migrations/<timestamp>_initial_schema.sql.
openstead db push --dry-run
openstead db push
openstead migration list
```

Use an account or organization-scoped access token with `database_migrations_read` and `database_migrations_write`. Read-only listing requires only the read permission. Project-scoped tokens are not currently supported. Credentials are read from the environment and never written to the project configuration. For a remote API, set `OPENSTEAD_API_URL` to its HTTPS origin before linking and running commands. A linked configuration cannot silently redirect the token to a different origin.

Migration files use `YYYYMMDDHHmmss_name.sql` under `openstead/migrations/`. Configuration stores only the project reference and API origin. Keep applied files unchanged and available locally. The push command checks remote SQL against the original local files, applies pending versions in order, and stops at the first failure. Missing or edited applied files and legacy history without verifiable SQL require reconciliation before pushing; they are never silently reapplied.

Each migration's SQL and history entry commit together. A failure rolls back that migration; earlier successfully committed migrations remain applied. Retrying an already committed version with identical SQL is safe. Concurrent migrations serialize using a database transaction lock. SQL executes with the restricted project database owner, with a 30-second batch deadline, a 3-second lock timeout, and the platform's SQL policy. Split migrations larger than 950 KB or 250 statements. Operations that cannot run inside a transaction, such as concurrent index creation, are not supported by this command. Writes to the local High Availability test cluster are explicitly unavailable.

The dashboard retains the original migration table, search, SQL side panel and terminal instructions with Openstead copy. The internal `supabase_migrations.schema_migrations` identifier is retained for migration-history compatibility; no Supabase-hosted API is called. Legacy version-only history remains readable, with an explicit message when SQL was not stored.
