FROM rust:1.98.0-bookworm AS builder
RUN apt-get update && apt-get install -y --no-install-recommends curl llvm-dev libclang-dev clang cmake binutils libblas-dev liblapack-dev libopenblas-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /usr/src/edge-runtime
RUN curl -fsSL https://api.github.com/repos/opensteadhq/edge-runtime/tarball/0bfc07012d0aed9982dc62be64a0a738658597e0 -o /tmp/source.tar.gz && tar -xzf /tmp/source.tar.gz --strip-components=1 && rm /tmp/source.tar.gz
ENV CARGO_BUILD_JOBS=2
RUN cargo build --locked --release -p cli && strip target/release/edge-runtime
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends libssl3 libblas3 liblapack3 libopenblas0 ca-certificates && rm -rf /var/lib/apt/lists/* && useradd --create-home --uid 1000 proof
COPY --from=builder /usr/src/edge-runtime/target/release/edge-runtime /usr/local/bin/edge-runtime
COPY edge-main.ts /functions/main/index.ts
COPY edge-user.ts /functions/source/index.ts
ENV OPENSTEAD_PARENT_SENTINEL=isolated-parent-test-value
USER proof
ENTRYPOINT ["edge-runtime", "start", "--main-service", "/functions/main", "--policy", "per_worker", "-p", "10000"]
