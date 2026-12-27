# Pipelines runtime

Pipelines uses the original dashboard replication components and the
`opensteadhq/etl` standalone replicator. The source revision is pinned by
`ETL_IMAGE` in `src/project-pipeline-config.ts`.

Build the ClickHouse runtime from that fork checkout:

```sh
docker build -f apps/platform/runtime/etl.Dockerfile \
  -t openstead/etl-replicator:7f38ae46eee79739306f6ce8aa39e16a21c5e79d \
  /path/to/etl
```

The small image enables ClickHouse and durable usage reporting. Build the complete fork Dockerfile
with the egress feature for BigQuery, DuckLake, Snowflake and durable accounting.
Provider credentials are required for live destination acceptance.

Each pipeline has an isolated container, resource limits, a project network,
encrypted destination credentials, and stable replication identity. Source helpers
are installed separately with administrator privileges; the running connector
uses the project replication role and a dedicated non-superuser state role. Manual
stop preserves checkpoints. Deletion removes the runtime and its inactive
replication slots, without deleting destination tables or the source publication.
Disabling Pipelines after deleting its pipelines removes the managed `etl` schema,
DDL trigger, service roles, and inactive service-owned slots. A schema owned by
a customer role is preserved and blocks disabling with a clear error. Source
publications, application tables and destination data are preserved.
Project deletion removes associated pipeline containers. Project pause/resume
preserves the requested running state.

Public destinations require HTTPS on port 443 or 8443. Private addresses,
redirects, embedded credentials and URL query parameters are rejected. Resolved
public addresses are pinned for validation and configured in the runtime's host
mapping. A destination host or user change does not inherit saved credentials.

For disposable local acceptance tests only, set `OPENSTEAD_ETL_TEST_ENDPOINT`
to the exact loopback ClickHouse origin. The dashboard test process also needs
`NEXT_PUBLIC_OPENSTEAD_ETL_TEST_ENDPOINT` set to that same origin. These exceptions
are ignored in production. The Docker engine rewrites the loopback host to
`host.docker.internal` for this explicitly configured test target.

```sh
cd apps/platform
OPENSTEAD_ETL_TEST_ENDPOINT=http://127.0.0.1:18123 \
  node --env-file=.env test/project-pipelines.integration.mjs
```

The acceptance test uses the explicitly selected local fixture file, verifies
initial copy, inserts, updates, deletes, stop/start and checkpoint recovery, and
cleans up its pipeline, source tables and publication. It expects a disposable
ClickHouse container named `openstead-f070-clickhouse` on the fixture's project
network, exposing its HTTP listener on loopback port 18123.

Local cost estimates currently report zero Openstead charges. Production metering and organization billing mappings must be explicitly
configured as described below before production routes become available.

## Additional destinations and usage billing

The adapter accepts BigQuery service-account JSON, Snowflake RSA key pairs, and
DuckLake PostgreSQL catalogs with S3 storage. Provider validation uses fixed Google
and Snowflake HTTPS endpoints. DuckLake catalogs require verified TLS and public
addresses. The managed-project catalog/storage shortcut is not yet supported;
the original component defaults to manual fields and disables that shortcut. Local acceptance can explicitly
allow a single catalog URL using `OPENSTEAD_ETL_TEST_CATALOG`.

Build the full fork image and set

```sh
docker build -f crates/etl-replicator/Dockerfile --build-arg ENABLE_EGRESS=true \
  -t openstead/etl-replicator:7f38ae46eee79739306f6ce8aa39e16a21c5e79d-all .
```

Then set
`OPENSTEAD_ETL_ALL_IMAGE` to its immutable tag. Startup checks the image’s destination capability label; production also requires its durable-usage label. Enable the original destination
choices with `NEXT_PUBLIC_OPENSTEAD_ETL_ALL_ENABLED=true` only after installing
that image. The engine writes acknowledged byte records to a persistent mounted
journal. The importer commits event IDs and byte offsets atomically; restart,
partial writes and importer replay cannot duplicate an existing event ID.
Pipeline running time is recorded in seconds from Docker process timestamps.

Production activation additionally requires:

- `OPENSTEAD_ETL_PRODUCTION_ENABLED=true`
- Openstead's approved rates are $0.06 per running pipeline hour, $0.60 per
  decimal GB copied during backfill, and $2.00 per decimal GB replicated.
  The platform uses these rates for estimates and usage totals. Configure
  matching metered prices in Stripe before enabling production usage. Set
  `OPENSTEAD_ETL_STRIPE_RATES_VERIFIED=true` only after the live Stripe prices
  attached to customer subscriptions match these rates; the readiness check
  does not inspect Stripe prices.

  Stripe meter events carry whole seconds and whole bytes. Configure each
  monthly metered price against those raw units: $0.06 per 3,600 seconds,
  $0.60 per 1,000,000,000 copied bytes, and $2.00 per 1,000,000,000
  replicated bytes. Verify an invoice preview against the platform's estimate
  before enabling production billing.
- `STRIPE_SECRET_KEY` and meter event names in `OPENSTEAD_ETL_SECONDS_METER`,
  `OPENSTEAD_ETL_COPY_BYTES_METER`, `OPENSTEAD_ETL_STREAM_BYTES_METER`.
- An enabled, operator-managed `pipeline_billing_accounts` mapping for each
  organization to its Stripe customer. Customers cannot assign this mapping.
- One active Stripe subscription per customer tagged with `metadata.openstead_plan`
  (`free`, `pro`, `team`, `enterprise` or `platform`). Its real billing period is read
  through the versioned Stripe API; ambiguous or unavailable subscriptions fail closed.

Stripe meters must aggregate `payload[value]` by sum and identify the customer
with `payload[stripe_customer_id]`. Configure Stripe price scaling for seconds
per hour and bytes per decimal GB. Price configuration must match these rates.
The outbox uses the event ID as both the identifier and idempotency key. Failed
deliveries retry with backoff. Undelivered events older than 23 hours remain in
the ledger for operator reconciliation and are never automatically resubmitted
outside the duplicate-protection window. HTTP acceptance is delivery, not proof
of invoice settlement; production Stripe acceptance still requires real credentials.

Usage totals and daily quantities use the existing organization Usage API and
original Pipelines components. Ledger rows survive pipeline deletion. Organization deletion removes its active billing mapping and detaches retained accounting records without discarding their delivery evidence. Journals
must reside on durable host storage and must not be manually truncated. Keep
backups of both the ledger and journals. Process failure between destination
acknowledgment and journal fsync is not an exactly-once billing guarantee; replay
may be metered again by the engine. Validate the business policy for replayed
payloads before activating paid pipelines.

## Local full-engine acceptance

The full image must include BigQuery, ClickHouse, DuckLake, Snowflake, the
DuckLake maintenance binary, and the matching vendored DuckDB extensions.
The destination label is checked before runtime creation so a minimal image
cannot accidentally stand in for a full build.

Run `test/project-pipelines.integration.mjs` with the full image and
`OPENSTEAD_ETL_EXPECT_JOURNAL=true` to check ClickHouse initial copy, live
changes, restart recovery and acknowledged usage import.

`test/project-pipeline-ducklake.integration.mjs` checks the same lifecycle
against a disposable PostgreSQL catalog and S3-compatible bucket. Set
`OPENSTEAD_ETL_DESTINATION_FILE` to a private JSON configuration file,
`OPENSTEAD_ETL_TEST_CATALOG` to its exact local catalog URL, and
`OPENSTEAD_DUCKLAKE_READER`/`OPENSTEAD_DUCKLAKE_READER_SCRIPT` to an independent
DuckDB reader that accepts one SQL argument and returns JSON rows. The reader
must attach the destination as `lake`. It verifies destination rows after
pipeline deletion; remove only its disposable catalog and bucket afterward.
Never use a customer catalog for this test.

Run `test/project-pipeline-usage.integration.mjs` for the original Usage API
contracts, including byte units, allocations, daily totals and permissions.
Run `test/project-pipeline-metering.integration.mjs` for journal replay,
partial writes, concurrent runtime sampling, billing retries and retention.
BigQuery and Snowflake live destination acceptance requires customer-provided
warehouse credentials; local credential-contract tests do not prove remote writes.
