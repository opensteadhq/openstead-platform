#!/bin/bash
# Installed independently by the host administrator. Never execute repository deploy scripts here.
set -euo pipefail
export GIT_TERMINAL_PROMPT=0
root=/opt/openstead/apps/platform
state=/var/lib/openstead-release
cd "$state"
exec 9>lock
flock -n 9 || exit 0
revision() {
  curl --max-time 12 -fsS "$1/health" | python3 -c '
import json,sys,re
d=json.load(sys.stdin)
if d.get("status")!="healthy" or d.get("service")!="openstead-accounts" or not re.fullmatch("[0-9a-f]{40}",d.get("revision","")): sys.exit(1)
print(d["revision"])'
}
remote=https://github.com/opensteadhq/openstead-platform.git
control=https://api.openstead.io
live=http://127.0.0.1:8083
old=$(cat current)
[[ $old =~ ^[0-9a-f]{40}$ ]]
new=$(revision "$control")
if [[ $old == "$new" && -s revision.env ]]; then
  [[ $(revision "$live") == "$(cut -d= -f2 revision.env)" ]]
  exit
fi
if [[ ! -d releases.git ]]; then
  git init --bare -q releases.git
  git -C releases.git remote add origin "$remote"
  git -C releases.git config remote.origin.promisor true
  git -C releases.git config remote.origin.partialclonefilter blob:none
fi
repo(){ git -C "$state/releases.git" "$@"; }
repo fetch --quiet --filter=blob:none --no-tags --depth=1 origin refs/heads/openstead
[[ $(repo rev-parse FETCH_HEAD) == "$new" ]] || { echo 'Waiting for Render to serve the production branch tip'; exit 1; }
git --git-dir="$state/releases.git" rev-parse --verify --quiet "refs/releases/$old" >/dev/null || repo fetch --quiet --filter=blob:none --no-tags --depth=1 origin "$old"
repo update-ref "refs/releases/$new" "$new"
repo diff --quiet "$old" "$new" -- apps/platform/{runtime,package.json,Dockerfile} vendor/instatus-otel-0.2.0.tgz apps/studio/components/interfaces/Organization/BillingSettings/BillingCustomerData/*.constants.ts || {
  echo 'Dependency, image or runtime assets changed. Review host compatibility before advancing.'; exit 1;
}
tmp=$(mktemp -d "$state/stage.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
repo diff --no-renames --no-ext-diff -U2 "$old" "$new" -- apps/platform/src > "$tmp/changes"
repo diff --no-renames --name-only "$old" "$new" -- apps/platform/src > "$tmp/files"
if grep -Ev '^apps/platform/src/[A-Za-z0-9_.-]+\.ts$' "$tmp/files" || grep -Eq 'mode (120000|160000)' "$tmp/changes"; then
  echo 'Unsupported source layout'; exit 1
fi
if [[ ! -s $tmp/files && -s revision.env ]]; then
  [[ $(revision "$live") == "$(cut -d= -f2 revision.env)" ]]
  echo "$new" > current.next
  mv current.next current
  echo "No runtime changes for $new"
  exit 0
fi
cp -a "$root/src" "$tmp/src"
cp "$root/package.json" "$tmp/package.json"
if [[ -s $tmp/changes ]]; then
  (cd "$tmp"; git apply --whitespace=nowarn -p3 changes)
  while read -r path; do
    file="$tmp/${path#apps/platform/}"
    if [[ -f $file ]]; then node --check "$file"; fi
  done < "$tmp/files"
fi
[[ $(revision "$control") == "$new" ]]
cp -a "$root/src" "$tmp/previous"
cp revision.env "$tmp/previous.env"
restore(){
  trap - ERR INT TERM
  echo 'Restoring previous release'
  cp -a "$tmp/previous/." "$root/src/"
  while read -r path; do
    rel=${path#apps/platform/src/}
    if [[ ! -f $tmp/previous/$rel ]]; then rm -f "$root/src/$rel"; fi
  done < "$tmp/files"
  cp "$tmp/previous.env" revision.env
  systemctl restart openstead-runtime
  exit 1
}
trap restore ERR INT TERM
while read -r path; do
  rel=${path#apps/platform/src/}
  if [[ -f $tmp/src/$rel ]]; then
    install -m 0644 "$tmp/src/$rel" "$root/src/$rel"
  else
    rm -f "$root/src/$rel"
  fi
done < "$tmp/files"
echo "OPENSTEAD_RUNTIME_REVISION=$new" > revision.env
systemctl restart openstead-runtime
for i in {1..20}; do
  sleep 2
  if [[ $(revision "$live" 2>/dev/null) == "$new" ]]; then
    sleep 3
    [[ $(revision "$live") == "$new" ]] || restore
    echo "$new" > current.next
    mv current.next current
    trap - ERR INT TERM
    rm -rf previous
    mv "$tmp/previous" previous
    echo "Runtime synchronized to $new"
    exit 0
  fi
done
restore
