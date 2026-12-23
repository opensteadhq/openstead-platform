FROM postgres:17-bookworm
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
 && curl -fsSL "https://github.com/supabase/pg_graphql/releases/download/v1.6.3/pg_graphql-v1.6.3-pg17-${TARGETARCH}-linux-gnu.deb" -o /tmp/pg_graphql.deb \
 && case "$TARGETARCH" in \
      arm64) echo 'fedcd9e774015d5f3c886e5e5bee07bdf1b41e6384b7db8e6c92c88988f7ac73  /tmp/pg_graphql.deb' | sha256sum -c - ;; \
      amd64) echo 'e827939c60bd1e0b861bf30206d04a274e354b1f8942d36fe4b7cd8889f4dc84  /tmp/pg_graphql.deb' | sha256sum -c - ;; \
      *) exit 1 ;; esac \
 && dpkg -i /tmp/pg_graphql.deb \
 && rm /tmp/pg_graphql.deb \
 && rm -rf /var/lib/apt/lists/*
