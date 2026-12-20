#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 --username postgres --dbname openstead_accounts <<'SQL'
\getenv auth_password AUTH_DATABASE_PASSWORD
SELECT format('CREATE ROLE openstead_auth LOGIN PASSWORD %L', :'auth_password') \gexec
CREATE SCHEMA auth AUTHORIZATION openstead_auth;
ALTER ROLE openstead_auth SET search_path TO auth;
GRANT ALL ON DATABASE openstead_accounts TO openstead_auth;
SQL
