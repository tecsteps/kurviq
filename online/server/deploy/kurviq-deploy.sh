#!/bin/sh
# Pull deploy (systemd timer kurviq-deploy.timer, every 2 minutes): builds and
# starts the commit of branch server-release of the public repo (CI moves it
# after its checks passed, only when the server's code changed), or the commit
# in /opt/kurviq/pin if that file exists (rollback: docs/server/RUNBOOK.md).
# GitHub never gets SSH access. This script is installed by hand (runbook),
# never replaced by a release.
set -eu
cd /opt/kurviq
REPO=https://github.com/tecsteps/kurviq.git
[ -d src/.git ] || git clone --quiet --filter=blob:none --no-checkout "$REPO" src
git -C src fetch --quiet origin server-release
if [ -s pin ]; then
  target="$(tr -d ' \n' < pin)"
  git -C src fetch --quiet origin "$target" 2>/dev/null || true
else
  target="$(git -C src rev-parse origin/server-release)"
fi
current="$(cat release 2>/dev/null || true)"
[ "$target" = "$current" ] && exit 0

echo "[deploy] ${current:-none} -> $target"
git -C src -c advice.detachedHead=false checkout --quiet --force "$target"
docker build --quiet -f src/online/server/Dockerfile -t "kurviq-server:$target" src >/dev/null
cp src/online/server/deploy/compose.yaml compose.yaml
export KURVIQ_RELEASE="$target" KURVIQ_BUILD="$(echo "$target" | cut -c1-12)"
docker compose --env-file .env run --rm migrate
docker compose --env-file .env up -d --remove-orphans
echo "$target" > release
# the last 3 releases' images stay (rollback without building); older ones go
{ grep -v "^$target\$" releases 2>/dev/null || true; echo "$target"; } | tail -n 3 > releases.next && mv releases.next releases
docker images kurviq-server --format '{{.Tag}}' | while read -r tag; do
  grep -qx "$tag" releases || docker rmi "kurviq-server:$tag" >/dev/null 2>&1 || true
done
echo "[deploy] done: $target"
