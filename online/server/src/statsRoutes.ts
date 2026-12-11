// The Worker's side of the statistics (phase 6; ./stats.ts): only ever
// called by the Worker itself (signed like every request, ./edge.ts; the
// Worker never forwards /internal/* from a browser).
//
//   GET  /internal/stats/key   { day, key }: today's random key (base64). The
//                              Worker hashes IP + user agent and relay scenes'
//                              Drive ids with it at the edge and sends only
//                              register positions.
//   POST /internal/stats/add   a batch { c: [[metric, dim, n], …], v?: { day, idx, rank },
//                              s?: [{ day, hour, h: { idx, rank }, d: { idx, rank } }] }: 204
//
// 404 while statistics are off on the server.

import { dayOf } from "./statsHll";
import { statsStore } from "./stats";
import { jsonResponse, readLimitedText } from "./web";

import type { WebHandler } from "./serverState";

/** a batch is a few dozen numbers */
const MAX_BODY = 8_192;

/** /internal/stats/… : null for other requests */
export const handleStatsRoutes: WebHandler = async (request) => {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith("/internal/stats/")) {
    return null;
  }
  const store = statsStore();
  if (!store) {
    return jsonResponse(404, { error: "Statistics are off" });
  }
  if (pathname === "/internal/stats/key" && request.method === "GET") {
    const day = dayOf(Date.now());
    const key = await store.dayKey(day);
    return jsonResponse(200, { day, key: Buffer.from(key).toString("base64") });
  }
  if (pathname === "/internal/stats/add" && request.method === "POST") {
    const text = await readLimitedText(request.body, MAX_BODY);
    if (text === null) {
      return jsonResponse(413, { error: "Too large" });
    }
    let batch: unknown;
    try {
      batch = JSON.parse(text || "{}");
    } catch {
      return jsonResponse(400, { error: "Not JSON" });
    }
    await store.ingest((batch && typeof batch === "object" ? batch : {}) as Record<string, unknown>);
    return new Response(null, { status: 204 });
  }
  return jsonResponse(404, { error: "Not found" });
};
