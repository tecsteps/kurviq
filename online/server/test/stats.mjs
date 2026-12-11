// End-to-end test of the statistics on a running server (phase 6, src/stats.ts):
// the Worker's internal routes (the day's key, a batch with counts and
// positions), a scene created and its room joined, then the numbers in
// Postgres after the minute's write. The server runs with STATS_ENABLED=on.
// Usage:
//   EDGE_SECRET=… SERVER=http://localhost:18181 DATABASE_URL=postgres://…/kurviq_p6a node online/server/test/stats.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";

import WebSocket from "ws";

const postgres = createRequire(import.meta.url)("postgres");

const SERVER = process.env.SERVER ?? "http://localhost:18181";
const SECRET = process.env.EDGE_SECRET;
const sql = postgres(process.env.DATABASE_URL, { onnotice: () => {} });
const enc = new TextEncoder();
const key = await crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

const user = { sub: `stats-${Date.now()}`, email: `stats${Date.now()}@example.com`, name: "Stella", avatar: null };
const headers = async (method, path, who) => {
  const ts = String(Date.now());
  const u = who ? Buffer.from(JSON.stringify(who)).toString("base64url") : "";
  const sig = hex(await crypto.subtle.sign("HMAC", key, enc.encode(`kurviq-edge-v1\n${ts}\n${method}\n${path}\n${u}\n`)));
  return { "x-kurviq-user": u, "x-kurviq-ts": ts, "x-kurviq-ip": "", "x-kurviq-sig": sig };
};
const call = async (method, path, who, body) =>
  fetch(SERVER + path, { method, headers: { ...(await headers(method, path, who)), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }); // NOSONAR S7044: the local server under test

const hour = new Date().toISOString().slice(0, 13);
const day = hour.slice(0, 10);
const value = async (metric, dim = "all") => Number((await sql`select value from stats_hourly where hour = ${hour} and metric = ${metric} and dim = ${dim}`)[0]?.value ?? 0);
const DIM = `e2e-${Date.now() % 1_000_000}`;
const before = { views: await value("views", DIM), created: await value("scenes_created"), live: await value("live_sessions") };

// the day's key: the same twice, 32 bytes
const k1 = await (await call("GET", "/internal/stats/key")).json();
const k2 = await (await call("GET", "/internal/stats/key")).json();
assert.equal(k1.day, day);
assert.equal(k1.key, k2.key);
assert.equal(Buffer.from(k1.key, "base64").length, 32);
console.log("PASS the day's key");

// unsigned: refused like everything else
assert.equal((await fetch(`${SERVER}/internal/stats/key`)).status, 401); // NOSONAR S7044: the local server under test
console.log("PASS unsigned requests refused");

// a batch: counts and a visitor position; another day's position dropped
const idx = 4000 + (Date.now() % 90);
const added = await call("POST", "/internal/stats/add", null, { c: [["views", DIM, 2]], v: { day, idx, rank: 3 } });
assert.equal(added.status, 204);
await call("POST", "/internal/stats/add", null, { v: { day: "2000-01-01", idx: 1, rank: 9 } });
const visitorsPeriod = `visitors|${day}`;
const reg = await sql`select rank from stats_hll where period = ${visitorsPeriod} and idx = ${idx}`;
assert.equal(reg[0]?.rank, 3);
assert.equal((await sql`select 1 from stats_hll where period = 'visitors|2000-01-01'`).length, 0);
console.log("PASS a batch's position kept, another day's dropped");

// a scene made and its room joined
const created = await call("POST", "/api/scenes", user, { name: `stats ${Date.now()}` });
assert.equal(created.status, 201);
const { id } = await created.json();
assert.match(id, /^[\w-]{1,64}$/, "the server's scene id is a plain path segment");
const path = `/api/scenes/${encodeURIComponent(id)}/live`;
const ws = new WebSocket(SERVER.replace(/^http/, "ws") + path, { headers: await headers("GET", path, user) });
await new Promise((resolve, reject) => {
  ws.on("open", () => ws.send(JSON.stringify({ t: "hello", v: 1 })));
  ws.on("message", (raw) => JSON.parse(String(raw)).t === "init" && resolve());
  ws.on("error", reject);
  setTimeout(() => reject(new Error("no init")), 10_000);
});
ws.close();
// written right after the join (not awaited by the room): a moment
const scenePeriods = [`scenes_hour|${hour}`, `scenes_day|${day}`];
const sceneRegisters = async () => (await sql`select count(*)::int as n from stats_hll where period in ${sql(scenePeriods)}`)[0].n;
for (let i = 0; i < 20 && (await sceneRegisters()) < 2; i++) { // NOSONAR S9382: polling, each check after the last
  await new Promise((resolve) => setTimeout(resolve, 100)); // NOSONAR S9382: polling
}
assert.ok((await sceneRegisters()) >= 2);
console.log("PASS the room join raised the active scenes' registers");

// the counts are written within a minute
const deadline = Date.now() + 75_000;
while (Date.now() < deadline && (await value("views", DIM)) < before.views + 2) { // NOSONAR S9382: polling, each check after the last
  await new Promise((resolve) => setTimeout(resolve, 2_000)); // NOSONAR S9382: polling
}
assert.equal(await value("views", DIM), 2);
assert.ok((await value("scenes_created")) >= before.created + 1);
assert.ok((await value("live_sessions")) >= before.live + 1);
console.log("PASS counts written: views, scenes_created, live_sessions (room join)");

await call("DELETE", `/api/scenes/${id}`, user);
await sql.end();
console.log("stats e2e: all good");
