# Pipelines runtime

Pipelines uses the original dashboard replication components and the
`opensteadhq/etl` standalone replicator. The source revision is pinned by
`ETL_IMAGE` in `src/project-pipeline-config.ts`.

Build the ClickHouse runtime from that fork checkout:

```sh
docker build -f apps/platform/runtime/etl.Dockerfile \
  -t openstead/etl-replicator:8c9e45834c60a375a635e76df3382e07c181389c \
  /path/to/etl
```

The image enables ClickHouse only. BigQuery, DuckLake and Snowflake are not
enabled by this adapter. They require separate connector configuration and
acceptance tests before being advertised.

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

Local cost estimates currently report zero Openstead charges. Production
metering and paid pipeline entitlements are not implemented by this adapter.
Production pipeline routes remain disabled until those requirements are implemented.
