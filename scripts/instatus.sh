#!/usr/bin/env bash
set -euo pipefail

site_id=cmy03mhoc02ur13q6aikbl6ip
base_url="https://api.dashboard.instatus.com/v1/$site_id"
command="${1:?Specify sourcemaps or deploy}"
shift

if [[ "$command" == "sourcemaps" ]]; then
  # Both Next zones share a release, so their maps must be uploaded together.
  # Each argument has the form public-prefix=build-output-directory.
  stage=$(mktemp -d)
  trap 'find "$stage" -depth -delete' EXIT
  map_count=0
  for entry in "$@"; do
    prefix="${entry%%=*}"
    directory="${entry#*=}"
    [[ "$entry" == *=* && -d "$directory" && "$prefix" != /* && "$prefix" != *..* ]] || {
      echo 'Invalid source map directory or public prefix' >&2
      exit 1
    }
    while IFS= read -r -d '' file; do
      relative="${file#"$directory"/}"
      target="$stage/$prefix/$relative"
      mkdir -p -- "$(dirname -- "$target")"
      cp -- "$file" "$target"
      rm -- "$file"
      map_count=$((map_count + 1))
    done < <(find "$directory" -type f -name '*.js.map' -print0)
  done
  if [[ "$map_count" == 0 || -z "${INSTATUS_API_KEY:-}" ]]; then exit 0; fi
fi

if [[ -z "${INSTATUS_API_KEY:-}" ]]; then exit 0; fi
release="${NEXT_PUBLIC_COMMIT_SHA:-${RENDER_GIT_COMMIT:-${VERCEL_GIT_COMMIT_SHA:-${GITHUB_SHA:-${GIT_SHA:-}}}}}"
if [[ -z "$release" ]]; then release=$(git rev-parse HEAD); fi
[[ "$release" =~ ^[0-9a-fA-F]{7,64}$ ]] || { echo 'Invalid Git release SHA' >&2; exit 1; }

case "$command" in
  sourcemaps)
    tar -cz -C "$stage" . | curl --silent --show-error --fail --max-time 180 \
      --output /dev/null --request POST "$base_url/sourcemaps?release=$release" \
      --header @<(printf 'Authorization: Bearer %s\n' "$INSTATUS_API_KEY") \
      -H 'Content-Type: application/gzip' --data-binary @-
    ;;
  deploy)
    for service in "$@"; do
      curl --silent --show-error --fail --max-time 15 --output /dev/null \
        "$base_url/deploys" \
        --header @<(printf 'Authorization: Bearer %s\n' "$INSTATUS_API_KEY") \
        --data-urlencode "service=$service" \
        --data-urlencode "environment=${INSTATUS_ENVIRONMENT:-production}" \
        --data-urlencode "version=$release" \
        --data-urlencode "commit=$release" \
        --data-urlencode "ref=${GITHUB_REF_NAME:-${RENDER_GIT_BRANCH:-${VERCEL_GIT_COMMIT_REF:-}}}" \
        --data-urlencode "author=${GITHUB_ACTOR:-${VERCEL_GIT_COMMIT_AUTHOR_LOGIN:-}}"
    done
    ;;
  *) echo 'Use sourcemaps or deploy' >&2; exit 1 ;;
esac
