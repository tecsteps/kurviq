// Usage statistics: anonymous counters per hour (UTC), nothing per person.
// See "Usage statistics" in CLAUDE.md (repo root) for how to read them.
//
// Server side only: counted from requests the browser makes anyway, in the
// Worker. Nothing runs in the visitor's browser for statistics (no beacons,
// no scripts, no storage).
//
//   page loads        navigations to the app's HTML (/, /<scene>, /s/…, /pub/…,
//                     /features) and the plain pages (imprint, privacy,
//                     terms, contact): by entry, country, device class
//   server events     relay tickets, agent tool calls,
//                     public scene reads, feedback and contact messages,
//                     sign-ins
//
// Everything goes to one Durable Object (Stats) that adds it up in its own
// storage and writes it to D1 (stats_hourly, stats_daily) with its alarm,
// every 15 minutes while there is something to write. A write to D1 is never
// lost nor applied twice: the counts stay in the object (as "in flight", with
// the write's id) until D1 confirmed them, and D1 notes the id in the same
// transaction (stats_flushes), so a write whose answer got lost is not repeated.
//
// Never stored: IP addresses, user agents, cookies, account or scene ids,
// scene names. The country comes from Cloudflare (request.cf.country), the
// device class (desktop / mobile / tablet) is derived from the user agent and
// the user agent dropped. Visitors per day are estimated with a HyperLogLog
// over a keyed hash of IP + user agent; the key is random per UTC day and
// deleted when the day is closed, then only the estimate is kept (the hashes
// themselves are never stored, only the HLL registers until the day closes).
// Active live scenes per hour work the same way with the scene's Drive id.
//
// SERVER_STATE "on" (phase 6, ./serverState.ts): the counts go to Kurviq's
// server instead (online/server/src/stats.ts, Postgres). The Worker asks it
// for the day's key, hashes IP + user agent (and relay scenes' Drive ids)
// here, and sends only the register positions: IP addresses and user agents
// never leave Cloudflare. The Stats object below stays for the way back.

import { DurableObject } from "cloudflare:workers";

import { HLL_BITS, dayOf, hllEstimate, hllPosition, hourOf, periodEnd, positionOf, scenePositions } from "../server/src/statsHll";

import { database } from "./database";
import type { D1 } from "./database";
import { FILE_ID_RE } from "./driveApi";
import { isDevOrigin } from "./origins";
import { callServer, serverStateOn } from "./serverState";
import type { ServerStateEnv } from "./serverState";

export { hllEstimate, hllPosition } from "../server/src/statsHll";

// -----------------------------------------------------------------------------
// what is counted
// -----------------------------------------------------------------------------

/** the plain pages around the app (built from online/pages) */
const PLAIN_PAGES: Record<string, string> = {
  "/about": "about",
  "/imprint": "imprint",
  "/privacy": "privacy",
  "/terms": "terms",
  "/contact": "contact",
};

/** Kurviq's own public scenes (scenes-plugin/src/publicScene.tsx PUBLIC_SCENES, online/scenes) */
const OWN_PUBLIC_SCENES = new Set(["features"]);

/** the agent tools (scenes-mcp/tools.mjs, excalidraw-mcp): anything else counts as "other" */
const MCP_TOOLS = new Set([
  "read_me",
  "create_view",
  "export_to_excalidraw",
  "save_checkpoint",
  "read_checkpoint",
  "add_font",
  "app_status",
  "clone_scene",
  "delete_scene",
  "edit_open_scene",
  "edit_scene",
  "export_pdf",
  "get_conflict",
  "get_scene",
  "list_scenes",
  "measure_text",
  "open_scene",
  "read_open_scene",
  "read_scene",
  "rename_scene",
  "resolve_conflict",
  "save_open_scene",
  "save_scene",
  "send_feedback",
  "set_local_only",
  "short_link",
  "validate_deck",
  "view_scene",
]);

/** crawlers, link previews and scripts: not counted */
const BOT_RE = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|curl|wget|python|httpclient|okhttp|go-http|java\/|headless|lighthouse|pingdom|uptime|monitor/i;

// -----------------------------------------------------------------------------
// the Worker's side
// -----------------------------------------------------------------------------

export type StatsEnv = ServerStateEnv & {
  STATS?: DurableObjectNamespace;
  /** "on" in wrangler.jsonc; anything else switches statistics off */
  STATS_ENABLED?: string;
  /** local dev (.dev.vars has DEV_ORIGIN): off unless STATS_DEV=1 (wrangler dev --var STATS_DEV:1) */
  DEV_ORIGIN?: string;
  STATS_DEV?: string;
};

/** [metric, dim, n] */
type Count = [string, string, number];
/** what the Worker sends to the Stats object */
type StatsBatch = { c: Count[]; /** IP + user agent, for the visitors estimate (hashed there, never stored) */ u?: string; /** live scenes' Drive ids, for the active scenes estimate (hashed there, never stored) */ s?: string[] };

const statsEnabled = (env: StatsEnv) => (!!env.STATS || serverStateOn(env)) && env.STATS_ENABLED === "on" && (!env.DEV_ORIGIN || env.STATS_DEV === "1");

const statsStub = (env: StatsEnv) => env.STATS!.get(env.STATS!.idFromName("stats"));

/** the server's key of the day (SERVER_STATE on), per isolate until the UTC day changes; null: not to be had now */
let serverKey: { day: string; key: Promise<{ day: string; key: Uint8Array } | null> } | null = null;

const serverDayKey = (env: StatsEnv) => {
  const day = dayOf(Date.now());
  if (serverKey?.day !== day) {
    const key = callServer(env, "/internal/stats/key")
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as { day?: unknown; key?: unknown } | null;
        return res.ok && typeof body?.day === "string" && typeof body.key === "string" ? { day: body.day, key: Uint8Array.from(atob(body.key), (char) => char.charCodeAt(0)) } : null; // NOSONAR S7758: base64 decoding reads binary bytes, not Unicode code points
      })
      .catch(() => null);
    serverKey = { day, key };
    // not cached when it failed: asked again with the next count
    void key.then((value) => {
      if (!value && serverKey?.key === key) {
        serverKey = null;
      }
    });
  }
  return serverKey.key;
};

/** for tests: the next count asks the server for the day's key again */
export const forgetServerKeyForTests = () => {
  serverKey = null;
};

/**
 * The batch as the server takes it (SERVER_STATE on): the counts, and for the
 * visitor and relay scenes only their positions in the estimates, hashed here
 * with the day's key. IP address and user agent never leave Cloudflare.
 */
export const serverBatch = async (env: StatsEnv, batch: StatsBatch, now = Date.now()) => {
  const out: { c: Count[]; v?: { day: string; idx: number; rank: number }; s?: Array<{ day: string; hour: string; h: unknown; d: unknown }> } = { c: batch.c };
  const scenes = (batch.s ?? []).filter((fileId) => FILE_ID_RE.test(fileId)).slice(0, 5);
  if (batch.u === undefined && !scenes.length) {
    return out;
  }
  const key = await serverDayKey(env);
  if (!key) {
    return out;
  }
  if (typeof batch.u === "string" && batch.u.length <= 2000) {
    // the same value the Stats object hashes: "visitor\n<ip>\n<user agent>"
    out.v = { day: key.day, ...(await positionOf(key.key, "visitors", `visitor\n${batch.u}`)) };
  }
  if (scenes.length) {
    const hour = hourOf(now);
    out.s = [];
    for (const fileId of scenes) {
      out.s.push({ day: key.day, hour, ...(await scenePositions(key.key, hour, fileId)) }); // NOSONAR S9382: a handful, in order
    }
  }
  return out;
};

const sendToServer = async (env: StatsEnv, batch: StatsBatch) => {
  const out = await serverBatch(env, batch);
  if (!out.c.length && !out.v && !out.s?.length) {
    return;
  }
  const res = await callServer(env, "/internal/stats/add", out);
  await res.body?.cancel();
};

/** hand a batch to the Stats object (or, SERVER_STATE on, the server), after the response (one request) */
const recordStats = (env: StatsEnv, ctx: ExecutionContext, batch: StatsBatch) => {
  if (!statsEnabled(env) || (!batch.c.length && !batch.s?.length)) {
    return;
  }
  if (serverStateOn(env)) {
    ctx.waitUntil(sendToServer(env, batch).catch(() => {}));
    return;
  }
  ctx.waitUntil(
    statsStub(env)
      .fetch("https://stats/add", { method: "POST", body: JSON.stringify(batch) })
      .then((res) => res.body?.cancel())
      .catch(() => {}),
  );
};

/** count one thing */
export const countStat = (env: StatsEnv, ctx: ExecutionContext, metric: string, dim = "all") => recordStats(env, ctx, { c: [[metric, dim, 1]] });

const countryOf = (request: Request) => {
  const country = String((request as { cf?: { country?: unknown } }).cf?.country ?? ""); // NOSONAR S6551: Cloudflare country metadata is stringified before the strict two-character allowlist
  return /^[A-Z][A-Z0-9]$/.test(country) ? country : "XX";
};

/** desktop / mobile / tablet, from the user agent (which is not kept) */
export const deviceOf = (ua: string) => {
  if (/iPad|Tablet|PlayBook|Silk|Kindle|Android(?!.*Mobi)/i.test(ua)) {
    return "tablet";
  }
  return /Mobi|iPhone|iPod|Android|Windows Phone/i.test(ua) ? "mobile" : "desktop";
};

const isBot = (ua: string) => !ua || BOT_RE.test(ua);

/** which page a navigation loads: the app (any scene), a shared scene, Kurviq's own public scene, a plain page */
export const entryOf = (pathname: string) => {
  const withoutHtml = pathname.replace(/\.html$/, "");
  let end = withoutHtml.length;
  while (end > 0 && withoutHtml[end - 1] === "/") {
    end--;
  }
  const path = withoutHtml.slice(0, end) || "/";
  if (PLAIN_PAGES[path]) {
    return PLAIN_PAGES[path];
  }
  if (path.startsWith("/s/") || path.startsWith("/pub/")) {
    return "shared";
  }
  let name = path.slice(1);
  try {
    name = decodeURIComponent(name);
  } catch {}
  return OWN_PUBLIC_SCENES.has(name) ? "features" : "app";
};

/**
 * A page load worth counting: a top-level navigation of a browser (Fetch
 * Metadata: Sec-Fetch-Mode navigate, Sec-Fetch-Dest document, or empty when
 * the service worker forwards it), not a
 * prefetch / prerender, answered with an HTML page (or 304 for a cached
 * one). Assets, API calls, the
 * service worker's own fetches, iframes and scripts never match.
 */
export const isPageLoad = (request: Request, response: Response) => {
  const headers = request.headers;
  return (
    request.method === "GET" &&
    headers.get("Sec-Fetch-Mode") === "navigate" &&
    // "empty": the page load forwarded by the app's service worker (network first, its fetch keeps
    // mode navigate but has no destination); pages can't make navigate requests themselves
    (headers.get("Sec-Fetch-Dest") === "document" || headers.get("Sec-Fetch-Dest") === "empty") &&
    !/prefetch|prerender/i.test(`${headers.get("Sec-Purpose") ?? ""} ${headers.get("Purpose") ?? ""} ${headers.get("X-Moz") ?? ""}`) &&
    // 304: the browser revalidated its cached copy of the page (a reload): a page load all the same
    (response.status === 200
      ? (response.headers.get("Content-Type") ?? "").includes("text/html")
      : response.status === 304 && !/\.(?!html$)[A-Za-z0-9]{1,8}$/.test(new URL(request.url).pathname)) &&
    !isBot(headers.get("User-Agent") ?? "")
  );
};

/** a page load: entry, country, device class, and the visitor for the daily estimate (hashed in the Stats object) */
export const pageStats = (request: Request, response: Response, env: StatsEnv, ctx: ExecutionContext) => {
  if (!statsEnabled(env) || !isPageLoad(request, response)) {
    return;
  }
  const ua = request.headers.get("User-Agent") ?? "";
  recordStats(env, ctx, {
    c: [
      ["views", entryOf(new URL(request.url).pathname), 1],
      ["views_country", countryOf(request), 1],
      ["views_device", deviceOf(ua), 1],
    ],
    u: `${request.headers.get("CF-Connecting-IP") ?? ""}\n${ua}`,
  });
};

/**
 * A public scene's link opened (/s/… or /pub/… of a scene shared "anyone with
 * the link": the Worker looks up its name) or its name asked for
 * (/api/public/<fileId>); version polls not counted. The viewer reads the
 * content from Drive in the browser: that never reaches the Worker.
 */
export const publicReadStats = (request: Request, env: StatsEnv, ctx: ExecutionContext) => {
  const url = new URL(request.url);
  const fileId = /^\/api\/public\/([^/]+)$/.exec(url.pathname)?.[1];
  const pageOrName = fileId === undefined ? !url.pathname.startsWith("/api/") : FILE_ID_RE.test(fileId);
  if (request.method === "GET" && pageOrName && !isBot(request.headers.get("User-Agent") ?? "")) {
    countStat(env, ctx, "public_reads");
  }
};

/**
 * Local tests only (wrangler dev with DEV_ORIGIN and STATS_DEV=1, never in
 * production): POST /api/stats-dev/flush?now=<ms> writes to D1 at once, as
 * the alarm would at that time (a later `now` closes today's estimates);
 * POST /api/stats-dev/retention runs the hourly retention job now
 */
export const handleStatsDev = async (request: Request, env: StatsEnv, retention: () => Promise<unknown>) => {
  const url = new URL(request.url);
  if (request.method !== "POST" || !statsEnabled(env) || !env.STATS || serverStateOn(env) || !isDevOrigin(env.DEV_ORIGIN)) {
    return new Response("Not found", { status: 404 });
  }
  if (url.pathname.endsWith("/retention")) {
    return new Response(JSON.stringify(await retention()), { headers: { "Content-Type": "application/json" } });
  }
  return statsStub(env).fetch(`https://stats/flush${url.search}`, { method: "POST" });
};

/** agent tool calls, by tool name */
export const mcpStats = (env: StatsEnv, ctx: ExecutionContext, names: string[]) => {
  const counts = new Map<string, number>();
  for (const name of names) {
    const tool = MCP_TOOLS.has(name) ? name : "other";
    counts.set(tool, (counts.get(tool) ?? 0) + 1);
  }
  recordStats(env, ctx, { c: [...counts].map(([tool, n]) => ["mcp_calls", tool, n]) });
};

/** a bug report or change request was stored */
export const feedbackStats = (env: StatsEnv, ctx: ExecutionContext, source: "app" | "agent") => countStat(env, ctx, "feedback", source);

/**
 * Responses of the Worker's own routes worth counting: relay tickets (a tab
 * joins a Drive scene's relay to work on it together, docs/relay/CONCEPT.md;
 * reconnects ask again) and completed sign-ins. Only for kurviq.com's own
 * pages (the local install is not counted).
 */
export const routeStats = (request: Request, response: Response, env: StatsEnv, ctx: ExecutionContext) => {
  if (!statsEnabled(env) || response.status >= 400) {
    return;
  }
  const url = new URL(request.url);
  if (url.pathname === "/auth/callback") {
    // the app's sign-in (the local install's goes back with a fragment, not ?google=)
    const done = /[?&]google=(connected|nodrive)\b/.exec(response.headers.get("Location") ?? "");
    if (done) {
      countStat(env, ctx, "sign_ins", done[1] === "connected" ? "drive" : "nodrive");
    }
    return;
  }
  const relay = /^\/relay\/([^/]+)\/ticket$/.exec(url.pathname);
  if (relay && request.method === "POST" && response.status === 200 && FILE_ID_RE.test(relay[1]) && request.headers.get("Origin") === url.origin) {
    recordStats(env, ctx, { c: [["live_sessions", "all", 1]], s: [relay[1]] });
  }
};

// -----------------------------------------------------------------------------
// the Durable Object
// -----------------------------------------------------------------------------

const FLUSH_MS = 15 * 60_000;
/** D1 takes at most 100 bound values per statement: 25 rows of 4 */
const ROWS_PER_INSERT = 25;


/** written D1 ids (stats_flushes) are kept this long: far longer than any retry */
const FLUSH_IDS_DAYS = 7;

type HourRow = { hour: string; metric: string; dim: string; value: number };

/** STATS_FLUSH_MS: a shorter flush interval for local tests (only with a local DEV_ORIGIN) */
type StatsDoEnv = { FEEDBACK?: D1; DEV_ORIGIN?: string; STATS_FLUSH_MS?: string };

export class Stats extends DurableObject<StatsDoEnv> {
  private readonly sql: SqlStorage;
  private readonly registers = new Map<string, Uint8Array>();
  private readonly keys = new Map<string, Promise<CryptoKey>>();
  private alarmAt: number | null | undefined;
  private readonly flushMs = FLUSH_MS;
  /** the hour estimates were last closed in (closing again only when it changes) */
  private closedAt = "";

  constructor(ctx: DurableObjectState, env: StatsDoEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    if (isDevOrigin(env.DEV_ORIGIN) && Number(env.STATS_FLUSH_MS) >= 1_000) {
      this.flushMs = Number(env.STATS_FLUSH_MS);
    }
    this.sql.exec(`CREATE TABLE IF NOT EXISTS pending (hour TEXT NOT NULL, metric TEXT NOT NULL, dim TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY (hour, metric, dim)) WITHOUT ROWID`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS hll (period TEXT NOT NULL, idx INTEGER NOT NULL, rank INTEGER NOT NULL, PRIMARY KEY (period, idx)) WITHOUT ROWID`);
    // the day's random key for the hashes; deleted when the day is closed
    this.sql.exec(`CREATE TABLE IF NOT EXISTS day_key (day TEXT PRIMARY KEY, key BLOB NOT NULL)`);
    // daily estimates of closed days, until they are in D1 (the hourly one goes to pending)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS pending_daily (day TEXT NOT NULL, metric TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY (day, metric)) WITHOUT ROWID`);
    // hourly counts handed to D1 under a write id (batch), kept until D1 confirmed that write
    this.sql.exec(`CREATE TABLE IF NOT EXISTS inflight (batch TEXT NOT NULL, hour TEXT NOT NULL, metric TEXT NOT NULL, dim TEXT NOT NULL, value INTEGER NOT NULL, PRIMARY KEY (batch, hour, metric, dim)) WITHOUT ROWID`);
  }

  async fetch(request: Request) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/add") {
      await this.add((await request.json()) as StatsBatch);
      return new Response(null, { status: 204 });
    }
    // tests: write everything to D1 now (closing finished periods), as the alarm does
    if (request.method === "POST" && url.pathname === "/flush") {
      const now = Number(url.searchParams.get("now")) || Date.now();
      await this.flush(now);
      return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
    }
    return new Response("Not found", { status: 404 });
  }

  async alarm() {
    this.alarmAt = null;
    await this.flush(Date.now());
  }

  private async add(batch: StatsBatch) {
    const now = Date.now();
    const hour = hourOf(now);
    // a new hour (or day): finished estimates are closed first, without waiting for the alarm
    if (hour !== this.closedAt) {
      this.closePeriods(now);
    }
    for (const [metric, dim, n] of Array.isArray(batch?.c) ? batch.c.slice(0, 40) : []) {
      if (typeof metric === "string" && typeof dim === "string" && Number.isInteger(n) && n > 0 && n <= 1000) {
        this.sql.exec(
          `INSERT INTO pending (hour, metric, dim, value) VALUES (?, ?, ?, ?) ON CONFLICT (hour, metric, dim) DO UPDATE SET value = value + excluded.value`,
          hour,
          metric.slice(0, 40),
          dim.slice(0, 40),
          n,
        );
      }
    }
    const day = dayOf(now);
    if (typeof batch?.u === "string" && batch.u.length <= 2000) {
      await this.hllAdd(`visitors|${day}`, day, `visitor\n${batch.u}`);
    }
    for (const fileId of Array.isArray(batch?.s) ? batch.s.slice(0, 5) : []) {
      if (typeof fileId === "string" && FILE_ID_RE.test(fileId)) {
        await this.hllAdd(`scenes_hour|${hour}`, day, `scene\n${hour}\n${fileId}`); // NOSONAR S9382: in order on purpose (shared HLL registers and storage)
        await this.hllAdd(`scenes_day|${day}`, day, `scene\n${fileId}`); // NOSONAR S9382: in order on purpose (shared HLL registers and storage)
      }
    }
    // an alarm within 15 minutes covers everything just added (it reschedules itself)
    if (this.alarmAt == null || this.alarmAt > now + this.flushMs) {
      await this.schedule(now);
    }
  }

  /** the day's key: random, kept only until the day is closed */
  private dayKey(day: string) {
    let key = this.keys.get(day);
    if (!key) {
      const row = this.sql.exec<{ key: ArrayBuffer }>(`SELECT key FROM day_key WHERE day = ?`, day).toArray()[0];
      let raw: ArrayBuffer;
      if (row) {
        raw = row.key;
      } else {
        raw = crypto.getRandomValues(new Uint8Array(32)).buffer;
        this.sql.exec(`INSERT INTO day_key (day, key) VALUES (?, ?)`, day, raw);
      }
      key = crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      this.keys.set(day, key);
    }
    return key;
  }

  private registersOf(period: string) {
    let registers = this.registers.get(period);
    if (!registers) {
      const kind = period.split("|")[0];
      registers = new Uint8Array(2 ** HLL_BITS[kind]);
      for (const { idx, rank } of this.sql.exec<{ idx: number; rank: number }>(`SELECT idx, rank FROM hll WHERE period = ?`, period)) {
        registers[idx] = rank;
      }
      this.registers.set(period, registers);
    }
    return registers;
  }

  /** count a value into an estimate: only the register it touches is kept, never the value or its hash */
  private async hllAdd(period: string, day: string, value: string) {
    const hash = new Uint8Array(await crypto.subtle.sign("HMAC", await this.dayKey(day), new TextEncoder().encode(value)));
    const { index, rank } = hllPosition(hash, HLL_BITS[period.split("|")[0]]);
    const registers = this.registersOf(period);
    if (rank > registers[index]) {
      registers[index] = rank;
      this.sql.exec(`INSERT INTO hll (period, idx, rank) VALUES (?, ?, ?) ON CONFLICT (period, idx) DO UPDATE SET rank = excluded.rank`, period, index, rank);
    }
  }

  /** the next alarm: in 15 minutes with counts to write, else when the next estimate's period ends */
  private async schedule(now: number) {
    if (this.alarmAt === undefined) { // NOSONAR S6606: null is a cached result; only undefined triggers an alarm read
      this.alarmAt = await this.ctx.storage.getAlarm();
    }
    const pending = ["pending", "pending_daily", "inflight"].some((table) => this.sql.exec(`SELECT 1 FROM ${table} LIMIT 1`).toArray().length > 0);
    const periods = this.sql.exec<{ period: string }>(`SELECT DISTINCT period FROM hll`).toArray();
    const keys = this.sql.exec(`SELECT 1 FROM day_key LIMIT 1`).toArray().length > 0;
    let at = pending ? now + this.flushMs : Infinity;
    for (const { period } of periods) {
      at = Math.min(at, periodEnd(period) + 5_000);
    }
    if (keys && at === Infinity) {
      at = Date.parse(`${dayOf(now)}T00:00:00Z`) + 86_400_000 + 5_000;
    }
    if (at === Infinity) {
      return;
    }
    at = Math.max(at, now + 1_000);
    if (this.alarmAt == null || this.alarmAt > at) {
      await this.ctx.storage.setAlarm(at);
      this.alarmAt = at;
    }
  }

  private async d1() {
    const db = await database(this.env.FEEDBACK);
    if (!db) {
      throw new Error("no D1 database (FEEDBACK)");
    }
    return db;
  }

  /**
   * Finished periods: the estimate is computed and kept (pending, for D1),
   * the registers are deleted, and so are the keys of days that are over.
   * No D1 involved: this happens at the end of the day (the alarm, or the
   * first request after it) even while D1 is unreachable.
   */
  private closePeriods(now: number) {
    const periods = this.sql.exec<{ period: string }>(`SELECT DISTINCT period FROM hll`).toArray();
    for (const { period } of periods) {
      if (periodEnd(period) > now) {
        continue;
      }
      const [kind, at] = period.split("|");
      const value = hllEstimate(this.registersOf(period));
      if (kind === "scenes_hour") {
        this.sql.exec(
          `INSERT INTO pending (hour, metric, dim, value) VALUES (?, 'scenes_active', 'all', ?) ON CONFLICT (hour, metric, dim) DO UPDATE SET value = value + excluded.value`,
          at,
          value,
        );
      } else {
        this.sql.exec(
          `INSERT INTO pending_daily (day, metric, value) VALUES (?, ?, ?) ON CONFLICT (day, metric) DO UPDATE SET value = excluded.value`,
          at,
          kind === "visitors" ? "visitors" : "scenes_active",
          value,
        );
      }
      this.sql.exec(`DELETE FROM hll WHERE period = ?`, period);
      this.registers.delete(period);
    }
    const today = dayOf(now);
    this.sql.exec(`DELETE FROM day_key WHERE day < ?`, today);
    for (const day of this.keys.keys()) {
      if (day < today) {
        this.keys.delete(day);
      }
    }
    this.closedAt = hourOf(now);
  }

  /** the daily estimates of closed days (absolute values: writing one twice does no harm), deleted once D1 has them */
  private async flushDaily(db: D1) {
    const daily = this.sql.exec<{ day: string; metric: string; value: number }>(`SELECT day, metric, value FROM pending_daily`).toArray();
    if (!daily.length) {
      return;
    }
    await db.batch(
      daily.map((row) =>
        db
          .prepare(`INSERT INTO stats_daily (day, metric, dim, value) VALUES (?, ?, 'all', ?) ON CONFLICT (day, metric, dim) DO UPDATE SET value = excluded.value`)
          .bind(row.day, row.metric, row.value),
      ),
    );
    for (const row of daily) {
      this.sql.exec(`DELETE FROM pending_daily WHERE day = ? AND metric = ?`, row.day, row.metric);
    }
  }

  /**
   * One write of hourly counts (they are added to D1's): its id goes into
   * stats_flushes in the same transaction, so the write can be recognised as
   * done if its answer is lost
   */
  private async writeHourly(db: D1, batch: string, rows: HourRow[], now: number) {
    const statements = [
      db.prepare(`INSERT INTO stats_flushes (id, at) VALUES (?, ?)`).bind(batch, new Date(now).toISOString()),
      db.prepare(`DELETE FROM stats_flushes WHERE at < ?`).bind(new Date(now - FLUSH_IDS_DAYS * 86_400_000).toISOString()),
    ];
    for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
      const chunk = rows.slice(i, i + ROWS_PER_INSERT);
      statements.push(
        db
          .prepare(
            `INSERT INTO stats_hourly (hour, metric, dim, value) VALUES ${chunk.map(() => "(?, ?, ?, ?)").join(", ")} ON CONFLICT (hour, metric, dim) DO UPDATE SET value = stats_hourly.value + excluded.value`,
          )
          .bind(...chunk.flatMap((row) => [row.hour, row.metric, row.dim, row.value])),
      );
    }
    await db.batch(statements);
  }

  /**
   * The hourly counts. A write left in flight by an earlier flush (the object
   * was evicted, or D1's answer did not come) is finished first: done if D1
   * knows its id, else sent again under the same id. Then the pending counts
   * become the next write. Rows leave the object only after D1 confirmed them.
   */
  private async flushHourly(db: D1, now: number) {
    const left = this.sql.exec<{ batch: string }>(`SELECT DISTINCT batch FROM inflight`).toArray();
    for (const { batch } of left) {
      const done = await db.prepare(`SELECT 1 AS x FROM stats_flushes WHERE id = ?`).bind(batch).first(); // NOSONAR S9382: in order on purpose (one write after the other)
      if (!done) {
        const rows = this.sql.exec<HourRow>(`SELECT hour, metric, dim, value FROM inflight WHERE batch = ?`, batch).toArray();
        await this.writeHourly(db, batch, rows, now); // NOSONAR S9382: in order on purpose (one write after the other)
      }
      this.sql.exec(`DELETE FROM inflight WHERE batch = ?`, batch);
    }
    // the counts: moved to in flight at once (no await in between), so new counts go to the next write
    const rows = this.sql.exec<HourRow>(`SELECT hour, metric, dim, value FROM pending`).toArray();
    if (!rows.length) {
      return;
    }
    const batch = crypto.randomUUID();
    this.sql.exec(`INSERT INTO inflight (batch, hour, metric, dim, value) SELECT ?, hour, metric, dim, value FROM pending`, batch);
    this.sql.exec(`DELETE FROM pending`);
    await this.writeHourly(db, batch, rows, now);
    this.sql.exec(`DELETE FROM inflight WHERE batch = ?`, batch);
  }

  /** closes finished estimates and writes them and the counts to D1; what fails is kept for the next alarm */
  private async flush(now: number) {
    this.closePeriods(now);
    try {
      const db = await this.d1();
      // estimates of closed days / hours that wait for D1 (their registers and keys are gone already)
      await this.flushDaily(db);
      await this.flushHourly(db, now);
    } catch (error) {
      console.warn(`[stats] flush failed, retrying with the next alarm: ${(error as Error).message}`);
      if (this.alarmAt === undefined) { // NOSONAR S6606: null is a cached result; only undefined triggers an alarm read
        this.alarmAt = await this.ctx.storage.getAlarm();
      }
      if (this.alarmAt == null) {
        this.alarmAt = Date.now() + this.flushMs;
        await this.ctx.storage.setAlarm(this.alarmAt);
      }
      return;
    }
    await this.schedule(Math.max(now, Date.now()));
  }
}
