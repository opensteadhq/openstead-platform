ARG POSTGRES_BASE=openstead/project-postgres:17-integrations
FROM ${POSTGRES_BASE}
RUN apt-get update && apt-get install -y --no-install-recommends e2fsprogs util-linux && rm -rf /var/lib/apt/lists/*
COPY entrypoint.sh /usr/local/bin/openstead-disk-entrypoint
RUN chmod 755 /usr/local/bin/openstead-disk-entrypoint
ENTRYPOINT ["openstead-disk-entrypoint"]
CMD ["postgres", "-c", "max_connections=40", "-c", "shared_buffers=64MB"]
