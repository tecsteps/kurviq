#!/bin/sh
# The upstream excalidraw-mcp source the server's remote MCP bundles
# (build.mjs, src/agents/upstream.mjs), at the commit scripts/setup.mjs pins.
# Only the source is needed (our esbuild compiles src/server.ts; no pnpm, no
# bun). Used where there is no `npm run setup` checkout: the image build
# (Dockerfile) and CI's server job. Usage: sh upstream-mcp.sh <repo root>
set -eu
root="${1:-.}"
[ -f "$root/excalidraw-mcp/src/server.ts" ] && exit 0
commit="$(sed -n '/dir: "excalidraw-mcp"/,/commit:/s/.*commit: "\([0-9a-f]\{40\}\)".*/\1/p' "$root/scripts/setup.mjs")"
[ -n "$commit" ] || { echo "[upstream-mcp] no pinned commit in scripts/setup.mjs" >&2; exit 1; }
mkdir -p "$root/excalidraw-mcp"
cd "$root/excalidraw-mcp"
git init --quiet
git fetch --quiet --depth 1 https://github.com/excalidraw/excalidraw-mcp.git "$commit"
git -c advice.detachedHead=false checkout --quiet FETCH_HEAD
echo "[upstream-mcp] excalidraw-mcp at $commit"
