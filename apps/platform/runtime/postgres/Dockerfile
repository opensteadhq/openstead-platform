ARG BASE_IMAGE=openstead-local-postgres:17
FROM ${BASE_IMAGE} AS builder
RUN apt-get update && apt-get install -y --no-install-recommends git build-essential postgresql-server-dev-17 ca-certificates
RUN git clone --depth 1 --branch v0.8.1 https://github.com/pgvector/pgvector.git /tmp/pgvector \
 && make -C /tmp/pgvector PG_CONFIG=/usr/lib/postgresql/17/bin/pg_config with_llvm=no \
 && make -C /tmp/pgvector PG_CONFIG=/usr/lib/postgresql/17/bin/pg_config with_llvm=no install
RUN git clone --depth 1 --branch wal2json_2_6 https://github.com/eulerto/wal2json.git /tmp/wal2json \
 && make -C /tmp/wal2json PG_CONFIG=/usr/lib/postgresql/17/bin/pg_config with_llvm=no \
 && make -C /tmp/wal2json PG_CONFIG=/usr/lib/postgresql/17/bin/pg_config with_llvm=no install
FROM ${BASE_IMAGE}
COPY --from=builder /usr/lib/postgresql/17/lib/vector.so /usr/lib/postgresql/17/lib/vector.so
COPY --from=builder /usr/lib/postgresql/17/lib/wal2json.so /usr/lib/postgresql/17/lib/wal2json.so
COPY --from=builder /usr/share/postgresql/17/extension/vector* /usr/share/postgresql/17/extension/
