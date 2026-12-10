// Unit tests of the scenes plugin's pure parts (the pen and its relay, crypto,
// the drain; the stored scene metadata's migration; the tab API's version
// names). Run from the repo root:
//   excalidraw/node_modules/.bin/vitest run --config scenes-plugin/test/vitest.config.mts
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  // .md files as text, like the Worker build (online/build-worker.mjs): the agent instructions
  plugins: [{ name: "md-as-text", transform: (code: string, id: string) => (id.endsWith(".md") ? `export default ${JSON.stringify(code)};` : undefined) }],
  resolve: {
    alias: {
      "fractional-indexing": fileURLToPath(
        new URL(
          "../../excalidraw-mcp/node_modules/fractional-indexing/src/index.js",
          import.meta.url
        )
      ),
    },
  },
  test: {
    include: ["*.test.ts"],
    environment: "node",
    // child processes, ended with the run (a test that loops is killed with it, never left spinning)
    pool: "forks",
    testTimeout: 30_000,
  },
});
