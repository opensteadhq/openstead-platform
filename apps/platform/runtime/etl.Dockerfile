# syntax=docker/dockerfile:1
# Build context: the opensteadhq/etl checkout at the ETL_IMAGE commit.
ARG RUST_VERSION=1.95.0
FROM rust:${RUST_VERSION}-slim-trixie AS builder
ARG RUST_VERSION
ARG TARGETPLATFORM
ARG BUILDPLATFORM
ARG ENABLE_EGRESS="false"
# Use the image's installed toolchain without installing local lint components.
ENV RUSTUP_TOOLCHAIN=${RUST_VERSION}
ENV RUSTFLAGS="--cfg tokio_unstable -C panic=abort -C link-arg=-fuse-ld=lld"
WORKDIR /app
RUN test "$BUILDPLATFORM" = "$TARGETPLATFORM"

# TODO: remove protobuf-compiler once the upstream gcp-bigquery-client removes it from its deps.
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
    pkg-config \
    libssl-dev \
    protobuf-compiler \
    clang \
    lld \
    make && \
    rm -rf /var/lib/apt/lists/*

COPY . .
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,target=/app/target,sharing=locked \
    find crates -type f -exec touch {} + && \
    cargo build --locked --release -p etl-replicator --bin etl-replicator --no-default-features --features clickhouse,egress && \
    mkdir -p /app/bin && cp target/release/etl-replicator /app/bin/ && strip /app/bin/etl-replicator
FROM gcr.io/distroless/cc-debian13:nonroot
WORKDIR /app
COPY --from=builder /app/bin/etl-replicator ./etl-replicator
LABEL tech.openstead.etl.egress="true"
LABEL tech.openstead.etl.destinations="clickhouse"
USER nonroot:nonroot
ENTRYPOINT ["./etl-replicator"]
