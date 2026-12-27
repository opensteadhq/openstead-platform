#!/usr/bin/env bash
set -euo pipefail
umask 077

source /etc/openstead/public-postgres-acme.env
[[ "$POSTGRES_DOMAIN" =~ ^[a-z0-9-]+\.[a-z0-9.-]+$ ]]
base=/var/lib/openstead/public-postgres

for request in "$base"/requests/*; do
  ref=${request##*/}
  [[ "$ref" =~ ^[a-f0-9]{20}$ ]] || continue
  [[ -f "$request" && ! -L "$request" ]] || continue
  if [[ -z "$(find "$request" -mmin -5 -print)" ]]; then continue; fi
  host="$ref.$POSTGRES_DOMAIN"
  lineage="/etc/letsencrypt/live/$host"
  if [[ ! -s "$lineage/fullchain.pem" ]] ||
     ! openssl x509 -checkend 2592000 -noout -in "$lineage/fullchain.pem" >/dev/null; then
    certbot certonly --non-interactive --agree-tos --email "$ACME_EMAIL" \
      --dns-cloudflare --dns-cloudflare-credentials /etc/openstead/public-postgres-cloudflare.ini \
      --dns-cloudflare-propagation-seconds 15 --keep-until-expiring --cert-name "$host" -d "$host" || continue
  fi
  destination="$base/certificates/$host"
  if cmp -s "$lineage/fullchain.pem" "$destination/fullchain.pem" &&
     cmp -s "$lineage/privkey.pem" "$destination/privkey.pem"; then
    continue
  fi
  install -o root -g openstead -m 0750 -d "$destination"
  install -o root -g openstead -m 0640 "$lineage/fullchain.pem" "$destination/fullchain.pem.new"
  install -o root -g openstead -m 0640 "$lineage/privkey.pem" "$destination/privkey.pem.new"
  mv -f "$destination/privkey.pem.new" "$destination/privkey.pem"
  mv -f "$destination/fullchain.pem.new" "$destination/fullchain.pem"
done
