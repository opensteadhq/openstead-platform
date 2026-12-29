FROM postgrest/postgrest:v12.2.3 AS rest
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends libpq5 ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=rest /bin/postgrest /bin/postgrest
USER 1000
ENTRYPOINT ["/bin/sh", "-c", "export PGRST_JWT_SECRET=\"$JWT_SECRET\"; exec /bin/postgrest"]
