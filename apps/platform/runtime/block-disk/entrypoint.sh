#!/bin/bash
set -euo pipefail
# Never initialize or reformat here: provisioning owns allocation, restart only mounts it.
test -s /openstead-disk/data.ext4
test -s /openstead-disk/owner
mkdir -p /var/lib/postgresql/data
mount -o loop /openstead-disk/data.ext4 /var/lib/postgresql/data
export PGDATA=${OPENSTEAD_PGDATA:-/var/lib/postgresql/data/pgdata}
exec /usr/local/bin/docker-entrypoint.sh "$@"
