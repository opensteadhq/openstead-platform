FROM openstead-local-multigres:a0e8997
USER root
COPY entrypoint.sh /usr/local/bin/openstead-ha-entrypoint
RUN chmod 755 /usr/local/bin/openstead-ha-entrypoint
USER postgres
HEALTHCHECK --interval=10s --timeout=5s --start-period=180s CMD PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -p 5432 -U openstead_admin -d postgres -Atqc "SELECT 1" || exit 1
ENTRYPOINT ["/usr/local/bin/openstead-ha-entrypoint"]
