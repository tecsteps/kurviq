// Bundles the server (src/main.ts) into dist/server.mjs, one file with its
// dependencies, so the image needs only Node and this file (plus the SQL
// migrations, copied next to it). Shared code comes from scenes-mcp
// (element content, comments, scene names, the agents' MCP tools), like the
// app and the Worker use.
//
// The remote MCP (src/agents, phase 6) also bundles the upstream
// excalidraw-mcp tools from their TypeScript source (../../excalidraw-mcp/src/
// server.ts: the local checkout, or in the image the pinned commit cloned by
// the Dockerfile; no upstream build is needed) and the agent instructions
// (../worker/skill.ts with scenes-mcp's .md files as text).
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, "dist");
const UPSTREAM = path.resolve(HERE, "../../excalidraw-mcp");

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

/** packages the MCP shares with the upstream tools and scenes-mcp: always the server's own copy (one MCP SDK, one zod) */
const SHARED = /^(?:zod|@modelcontextprotocol\/(?:sdk|ext-apps))(?:\/.*)?$/;
/** the files whose node:fs/promises is the agents' shim (no local files of the agent here; src/agents/fsShim.ts) */
const SHIMMED = [path.join(UPSTREAM, "src") + path.sep, path.resolve(HERE, "../../scenes-mcp/media.mjs")];

const agentsPlugin = {
  name: "kurviq-agents",
  setup(b) {
    b.onResolve({ filter: SHARED }, (args) => {
      if (args.pluginData === "kurviq-shared") {
        return undefined;
      }
      return b.resolve(args.path, { kind: args.kind, resolveDir: HERE, pluginData: "kurviq-shared" });
    });
    b.onResolve({ filter: /^node:fs\/promises$|^fs\/promises$/ }, (args) =>
      SHIMMED.some((prefix) => args.importer.startsWith(prefix)) ? { path: path.join(HERE, "src/agents/fsShim.ts") } : undefined,
    );
  },
};

await build({
  entryPoints: [path.join(HERE, "src/main.ts")],
  outfile: path.join(DIST, "server.mjs"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  nodePaths: [path.join(HERE, "node_modules")],
  // ws loads these optional native speedups if present: not needed
  external: ["bufferutil", "utf-8-validate"],
  plugins: [agentsPlugin],
  loader: { ".md": "text" },
  banner: { js: "import { createRequire as __kq } from 'node:module'; const require = __kq(import.meta.url);" },
  minify: false,
  sourcemap: "linked",
  legalComments: "none",
  logLevel: "info",
});

cpSync(path.join(HERE, "migrations"), path.join(DIST, "migrations"), { recursive: true });
// the upstream tools' widget, when this checkout has it built (else the server fetches Kurviq's static copy)
const widget = path.join(UPSTREAM, "dist/mcp-app.html");
if (existsSync(widget)) {
  cpSync(widget, path.join(DIST, "mcp-app.html"));
}
