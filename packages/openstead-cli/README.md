# Openstead CLI

Install with Node.js 26 or later.

```sh
npm install -g @openstead/cli
openstead login
openstead link --project-ref YOUR_PROJECT_REF
```

For an MFA-enforced organization, complete MFA in Studio and authorize a new
`openstead login` from that session. Signing out of that session, removing its
factor, or session expiry ends its MFA grant. Older tokens require a new login.
Use `openstead link --project-ref YOUR_PROJECT_REF` again in directories linked to the old origin.

To build from the source repository instead, use Node 26 and pnpm 12.21.

```sh
pnpm --filter @openstead/cli build
npm link ./packages/openstead-cli
```

After `openstead login` and `openstead link --project-ref YOUR_PROJECT_REF`, run:

```sh
openstead functions new hello-world
openstead functions deploy hello-world
openstead functions download hello-world
openstead functions delete hello-world
openstead secrets list
openstead secrets set MY_KEY=my-value
openstead secrets unset MY_KEY
```

Function source lives in `openstead/functions/NAME/`. Downloads refuse to overwrite existing files.

Sign in to Openstead and manage SQL migrations for hosted projects. The CLI requires Node.js 26 or later and is available as a workspace build.

Build from the repository root:

```sh
pnpm --filter @openstead/cli build
```

Run the compiled entry point directly, or install the workspace package with your package manager so `openstead` is on your PATH. The examples below assume the command is installed.

```sh
openstead login
openstead init
openstead link --project-ref YOUR_PROJECT_REF
openstead migration new initial_schema
# Edit openstead/migrations/<timestamp>_initial_schema.sql.
openstead db push --dry-run
openstead db push
openstead migration list
```

Run `openstead login` to open the dashboard, or `openstead login --no-browser` to open the URL yourself. Match the request ID, select an organization and choose permissions. Approve access and enter the one-time code in the original terminal within five minutes. Each login replaces the active credential for this OS user. Revoke older tokens in the dashboard. The CLI saves the 30-day session token in your user directory. For CI, set `OPENSTEAD_ACCESS_TOKEN` to an account or organization-scoped token. Migration listing requires `database_migrations_read` and applying migrations requires `database_migrations_write`.

The default API origin is `https://api.openstead.io`. To target a local platform API, set `OPENSTEAD_API_URL=http://localhost:8083` and supply a token for that instance through `OPENSTEAD_ACCESS_TOKEN`. Saved browser credentials are used only with the hosted Openstead API.

Migration files use `YYYYMMDDHHmmss_name.sql` under `openstead/migrations/`. Configuration stores only the project reference and API origin. Keep applied files unchanged and available locally. The push command checks remote SQL against the original local files, applies pending versions in order, and stops at the first failure. Missing or edited applied files and legacy history without verifiable SQL require reconciliation before pushing; they are never silently reapplied.

Each migration's SQL and history entry commit together. A failure rolls back that migration; earlier successfully committed migrations remain applied. Retrying an already committed version with identical SQL is safe. Concurrent migrations serialize using a database transaction lock. SQL executes with the restricted project database owner, with a 30-second batch deadline, a 3-second lock timeout, and the platform's SQL policy. Split migrations larger than 950 KB or 250 statements. Operations that cannot run inside a transaction, such as concurrent index creation, are not supported by this command. Writes to the local High Availability test cluster are explicitly unavailable.

The dashboard retains the original migration table, search, SQL side panel and terminal instructions with Openstead copy. The internal `supabase_migrations.schema_migrations` identifier is retained for migration-history compatibility; no Supabase-hosted API is called. Legacy version-only history remains readable, with an explicit message when SQL was not stored.
