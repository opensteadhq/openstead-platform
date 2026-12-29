FROM supabase/gotrue:v2.200.0
USER root
RUN apk add --no-cache postgresql-client
COPY auth-init.sql /etc/auth-init.sql
USER supabase
CMD ["/bin/sh", "-c", "psql \"$GOTRUE_DB_DATABASE_URL\" -v ON_ERROR_STOP=1 -f /etc/auth-init.sql && export GOTRUE_JWT_SECRET=\"$JWT_SECRET\" && exec /usr/local/bin/auth"]
