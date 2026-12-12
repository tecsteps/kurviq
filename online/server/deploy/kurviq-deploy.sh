#!/bin/sh
# Pull deploy (systemd timer kurviq-deploy.timer, every 2 minutes): builds and
# starts the commit of branch server-release of the public repo (CI moves it
# after its checks passed, only when the server's code changed), or the commit
# in /opt/kurviq/pin if that file exists (rollback: docs/server/RUNBOOK.md).
# GitHub never gets SSH access. This script is installed by hand (runbook),
# never replaced by a release.
#
# Server tabs (RUNBOOK "Server tabs"): when COMPOSE_PROFILES in .env contains
# "tabs", it also builds the tabs image (online/tabs/Dockerfile) as
# kurviq-tabs:<commit>, and rebuilds it once a week (fresh apt-get: Chromium's
# security fixes) even when no release came. Without the profile it builds and
# starts exactly what it did before.
set -eu
cd /opt/kurviq
REPO=https://github.com/tecsteps/kurviq.git
week="$(date -u +%G-%V)"

# COMPOSE_PROFILES from .env (compose reads it there too); "tabs" in the list turns the tabs on
profiles="$(sed -n 's/^COMPOSE_PROFILES=//p' .env 2>/dev/null | tail -n 1 | tr -d "\"' ")"
tabs_on() { case ",$profiles," in *,tabs,*) return 0 ;; *) return 1 ;; esac; }

build_tabs() { # $1 = commit; the image of the commit's online/tabs, apt layer fresh per week
  local commit="$1"
  docker build --quiet --build-arg APT_WEEK="$week" -f "src/online/tabs/Dockerfile" -t "kurviq-tabs:$commit" src/online/tabs >/dev/null
}

[ -d src/.git ] || git clone --quiet --filter=blob:none --no-checkout "$REPO" src
git -C src fetch --quiet origin server-release
if [ -s pin ]; then
  target="$(tr -d ' \n' < pin)"
  git -C src fetch --quiet origin "$target" 2>/dev/null || true
else
  target="$(git -C src rev-parse origin/server-release)"
fi
current="$(cat release 2>/dev/null || true)"

if [ "$target" = "$current" ]; then
  # no release: only the weekly rebuild of the tabs image (same tag, new Chromium), if they are on
  if tabs_on && [ -f src/online/tabs/Dockerfile ] && [ "$(cat tabs-week 2>/dev/null || true)" != "$week" ]; then
    echo "[deploy] weekly rebuild of the tabs image ($week)"
    if build_tabs "$target"; then
      export KURVIQ_RELEASE="$target" KURVIQ_BUILD="$(echo "$target" | cut -c1-12)"
      # recreates only tabs and tabs-proxy (their image changed); app and the rest stay
      docker compose --env-file .env up -d tabs tabs-proxy
      echo "$week" > tabs-week
      docker image prune -f --filter label=org.kurviq.image=tabs >/dev/null 2>&1 || true
    else
      echo "[deploy] weekly tabs rebuild failed: the tabs keep their image (next try in 2 minutes)" >&2
    fi
  fi
  exit 0
fi

echo "[deploy] ${current:-none} -> $target"
git -C src -c advice.detachedHead=false checkout --quiet --force "$target"
docker build --quiet -f src/online/server/Dockerfile -t "kurviq-server:$target" src >/dev/null
if tabs_on && [ -f src/online/tabs/Dockerfile ]; then
  if build_tabs "$target"; then
    echo "$week" > tabs-week
  elif [ -n "$current" ] && docker image inspect "kurviq-tabs:$current" >/dev/null 2>&1; then
    # e.g. the Debian mirror is down: the release goes out, the tabs keep the previous image
    echo "[deploy] tabs image build failed: the tabs keep the image of $current"
    docker tag "kurviq-tabs:$current" "kurviq-tabs:$target"
  else
    echo "[deploy] tabs image build failed" >&2
    exit 1
  fi
fi
cp src/online/server/deploy/compose.yaml compose.yaml
export KURVIQ_RELEASE="$target" KURVIQ_BUILD="$(echo "$target" | cut -c1-12)"
docker compose --env-file .env run --rm migrate
docker compose --env-file .env up -d --remove-orphans
echo "$target" > release
# the last 3 releases' images stay (rollback without building); older ones go
{ grep -v "^$target\$" releases 2>/dev/null || true; echo "$target"; } | tail -n 3 > releases.next && mv releases.next releases
for repository in kurviq-server kurviq-tabs; do
  docker images "$repository" --format '{{.Tag}}' | while read -r tag; do
    grep -qx "$tag" releases || docker rmi "$repository:$tag" >/dev/null 2>&1 || true
  done
done
# a weekly rebuild leaves the image it replaced without a tag
docker image prune -f --filter label=org.kurviq.image=tabs >/dev/null 2>&1 || true
echo "[deploy] done: $target"
