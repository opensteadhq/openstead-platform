#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${POSTGRES_PASSWORD:?Missing cluster credential}"
case "$POSTGRES_PASSWORD" in *[!a-f0-9]*|'') echo 'Invalid cluster credential' >&2; exit 1;; esac
CONFIG_PATH="${MULTIGRES_CONFIG_PATH:-/multigres/cluster}"
if [ ! -f "$CONFIG_PATH/multigres.yaml" ]; then
  multigres cluster init --config-path "$CONFIG_PATH"
  sed -i "s/^\([[:space:]]*pg-password: \).*$/\1${POSTGRES_PASSWORD}/" "$CONFIG_PATH/multigres.yaml"
  sed -i 's/^\([[:space:]]*pg-user: \).*$/\1openstead_admin/' "$CONFIG_PATH/multigres.yaml"
  sed -i 's/15432/5432/g; s/15433/5433/g; s/15434/5434/g' "$CONFIG_PATH/multigres.yaml"
fi
exec /usr/local/bin/cluster-entrypoint.sh
