FROM supabase/gotrue:v2.200.0
USER root
RUN apk add --no-cache postgresql-client
USER supabase
CMD ["/bin/sh", "-c", "psql \"$GOTRUE_DB_DATABASE_URL\" -v ON_ERROR_STOP=1 -c 'create schema if not exists auth' -c 'alter role current_user set search_path = auth, public' && export GOTRUE_JWT_SECRET=\"$JWT_SECRET\" && exec /usr/local/bin/auth"]
