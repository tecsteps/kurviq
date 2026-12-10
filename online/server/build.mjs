// Bundles the server (src/main.ts) into dist/server.mjs, one file with its
// dependencies, so the image needs only Node and this file (plus the SQL
// migrations, copied next to it). Shared code comes from scenes-mcp
// (element content, comments, scene names), like the app and the Worker use.
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(HERE, "dist");

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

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
  banner: { js: "import { createRequire as __kq } from 'node:module'; const require = __kq(import.meta.url);" },
  minify: false,
  sourcemap: "linked",
  legalComments: "none",
  logLevel: "info",
});

cpSync(path.join(HERE, "migrations"), path.join(DIST, "migrations"), { recursive: true });
