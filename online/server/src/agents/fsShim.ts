// node:fs/promises as the agents' tools see it on the server (../../build.mjs
// points the imports of excalidraw-mcp's server.ts and scenes-mcp/media.mjs
// here, nothing else): there are no local files of the agent here. The
// upstream tools read their widget (mcp-app.html): from next to the bundle
// when the build had it (a local checkout with upstream built), else once from
// Kurviq's static assets (the Worker publishes it, online/build-worker.mjs),
// then kept in memory.

import { readFile as readLocal } from "node:fs/promises";
import path from "node:path";

let widgetDir: string | null = null;
let widgetOrigin: string | null = null;
let widget: Promise<string> | null = null;

/** where the widget is: the bundle's directory, and Kurviq's address to fetch it from otherwise */
export const setWidgetSource = (dir: string | null, origin: string | null) => {
  widgetDir = dir;
  widgetOrigin = origin;
  widget = null;
};

const loadWidget = async () => {
  if (widgetDir) {
    try {
      return await readLocal(path.join(widgetDir, "mcp-app.html"), "utf8");
    } catch {
      // not built next to the bundle: Kurviq's copy
    }
  }
  if (!widgetOrigin) {
    throw new Error("The diagram widget (mcp-app.html) is not available on this server");
  }
  const res = await fetch(`${widgetOrigin}/assets/mcp-app.html`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) {
    throw new Error(`The diagram widget (mcp-app.html) could not be loaded (${res.status})`);
  }
  return res.text();
};

const missing = (file: unknown) =>
  Object.assign(
    new Error(
      `"${String(file)}": local files are not available with the Kurviq MCP (it runs on kurviq.com, not on your machine). Pass the content inline instead (e.g. an http(s) URL or a data URL for images, the JSON itself instead of a file).`,
    ),
    { code: "ENOENT" },
  );

export const readFile = async (file: unknown) => {
  if (String(file).endsWith("mcp-app.html")) {
    widget ??= loadWidget().catch((error) => {
      widget = null; // tried again next time
      throw error;
    });
    return widget;
  }
  throw missing(file);
};

export const writeFile = (file: unknown): Promise<never> => Promise.reject(missing(file));

// scenes-mcp/media.mjs confines local paths with realpath first: no local files here either
export const realpath = (file: unknown): Promise<never> => Promise.reject(missing(file));

export default { readFile, writeFile, realpath };
