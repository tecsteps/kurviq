// Usage statistics on the server (phase 6): the Worker hashes at the edge
// with the server's day key and sends only register positions (never IP or
// user agent), the same positions the Worker's Stats object computed; the
// server takes only valid batches of today; finished periods become estimates
// and their registers and keys go (real Postgres, KURVIQ_TEST_PG).
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));

import { DUMP_EXCLUDES } from "../../online/server/src/backup";
import { connect, migrate } from "../../online/server/src/db";
import { StatsStore, batchOf, estimateRow, forgetOpenDays, initStats, mergeRegisters, validCount, countStat } from "../../online/server/src/stats";
import { HLL_BITS, dayOf, hllPosition, hourOf, periodEnd, positionOf, scenePositions, validPosition } from "../../online/server/src/statsHll";
import { handleStatsRoutes } from "../../online/server/src/statsRoutes";
import { forgetServerKeyForTests, pageStats, routeStats, serverBatch } from "../../online/worker/stats";

import type { Sql } from "../../online/server/src/db";

const KEY = new Uint8Array(32).map((_, i) => i + 1);
const KEY64 = Buffer.from(KEY).toString("base64");
const NOW = Date.parse("2026-12-10T10:30:00Z");

/** the Worker's Stats object's way: HMAC-SHA256 of the value with the day's key, then the position */
const doPosition = async (key: Uint8Array, value: string, bits: number) => {
  const hmac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const { index, rank } = hllPosition(new Uint8Array(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(value))), bits);
  return { idx: index, rank };
};

describe("the positions (Worker and server alike)", () => {
  it("are the Stats object's: visitors, the scene's hour and day", async () => {
    expect(await positionOf(KEY, "visitors", "visitor\n1.2.3.4\nUA")).toEqual(await doPosition(KEY, "visitor\n1.2.3.4\nUA", 12));
    const { h, d } = await scenePositions(KEY, "2026-12-10T10", "file-0123456789");
    expect(h).toEqual(await doPosition(KEY, "scene\n2026-12-10T10\nfile-0123456789", 10));
    expect(d).toEqual(await doPosition(KEY, "scene\nfile-0123456789", 12));
  });

  it("checks a position against its kind", () => {
    expect(validPosition({ idx: 4095, rank: 3 }, "visitors")).toEqual({ idx: 4095, rank: 3 });
    expect(validPosition({ idx: 4096, rank: 3 }, "visitors")).toBeNull();
    expect(validPosition({ idx: 1024, rank: 3 }, "scenes_hour")).toBeNull();
    expect(validPosition({ idx: 1, rank: 0 }, "visitors")).toBeNull();
    expect(validPosition({ idx: 1.5, rank: 2 }, "visitors")).toBeNull();
    expect(validPosition(null, "visitors")).toBeNull();
  });

  it("ends periods at the end of their hour or day", () => {
    expect(periodEnd("visitors|2026-12-10")).toBe(Date.parse("2026-12-11T00:00:00Z"));
    expect(periodEnd("scenes_hour|2026-12-10T10")).toBe(Date.parse("2026-12-10T11:00:00Z"));
  });
});

describe("what the server takes from the Worker", () => {
  it("checks counts like the Stats object did", () => {
    expect(validCount(["views", "app", 2])).toEqual(["views", "app", 2]);
    expect(validCount(["views", "app", 0])).toBeNull();
    expect(validCount(["views", "app", 1001])).toBeNull();
    expect(validCount(["views", 5, 1])).toBeNull();
    expect(validCount(["x".repeat(60), "app", 1])?.[0]).toHaveLength(40);
    const many = Array.from({ length: 60 }, () => ["views", "app", 1]);
    expect(batchOf({ c: many }, NOW).counts).toHaveLength(40);
  });

  it("takes positions of today (and this hour) only", () => {
    const day = dayOf(NOW);
    const hour = hourOf(NOW);
    const good = { idx: 5, rank: 2 };
    const taken = batchOf({ v: { day, ...good }, s: [{ day, hour, h: good, d: good }] }, NOW).registers;
    expect(taken.map((r) => r.period)).toEqual([`visitors|${day}`, `scenes_hour|${hour}`, `scenes_day|${day}`]);
    expect(batchOf({ v: { day: "2026-12-09", ...good } }, NOW).registers).toEqual([]);
    expect(batchOf({ s: [{ day, hour: "2026-12-10T09", h: good, d: good }] }, NOW).registers).toEqual([]);
    expect(batchOf({ s: [{ day, hour, h: { idx: 99999, rank: 1 }, d: good }] }, NOW).registers).toEqual([]);
  });

  it("merges registers touched twice (the highest rank)", () => {
    expect(
      mergeRegisters([
        { period: "p", idx: 1, rank: 2 },
        { period: "p", idx: 1, rank: 5 },
        { period: "p", idx: 1, rank: 3 },
        { period: "q", idx: 1, rank: 1 },
      ]),
    ).toEqual([
      { period: "p", idx: 1, rank: 5 },
      { period: "q", idx: 1, rank: 1 },
    ]);
  });

  it("turns finished periods into rows", () => {
    expect(estimateRow("scenes_hour|2026-12-10T10", [{ idx: 1, rank: 1 }])).toEqual({ table: "hourly", at: "2026-12-10T10", metric: "scenes_active", value: 1 });
    expect(estimateRow("visitors|2026-12-10", [{ idx: 1, rank: 1 }, { idx: 2, rank: 1 }])).toMatchObject({ table: "daily", metric: "visitors", value: 2 });
    expect(estimateRow("scenes_day|2026-12-10", [])).toMatchObject({ table: "daily", metric: "scenes_active", value: 0 });
  });

  it("never dumps the keys and registers", () => {
    expect(DUMP_EXCLUDES).toEqual(expect.arrayContaining(["--no-unlogged-table-data", "--exclude-table-data=stats_hll", "--exclude-table-data=stats_keys"]));
  });
});

describe("the Worker with the state on the server", () => {
  const env = { SERVER_STATE: "on", CLOUD_ORIGIN: "https://origin.test", EDGE_SECRET: "secret", STATS_ENABLED: "on" };
  let sent: Array<{ path: string; method: string; body: string; headers: Headers }> = [];
  let keyAnswers = 0;

  beforeEach(() => {
    sent = [];
    keyAnswers = 0;
    forgetServerKeyForTests();
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      const url = new URL(input);
      sent.push({ path: url.pathname, method: String(init.method), body: init.body ? await new Response(init.body).text() : "", headers: new Headers(init.headers) });
      if (url.pathname === "/internal/stats/key") {
        keyAnswers++;
        return new Response(JSON.stringify({ day: dayOf(Date.now()), key: KEY64 }), { headers: { "Content-Type": "application/json" } });
      }
      return new Response(null, { status: 204 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const ctxOf = () => {
    const waiting: Array<Promise<unknown>> = [];
    return { ctx: { waitUntil: (p: Promise<unknown>) => waiting.push(p) } as unknown as ExecutionContext, done: () => Promise.all(waiting) };
  };

  it("sends a page load's counts and only the visitor's position, never IP or user agent", async () => {
    const ua = "Mozilla/5.0 (Macintosh) SecretBrowser/1.0";
    const request = new Request("https://kurviq.com/plan", {
      headers: { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "User-Agent": ua, "CF-Connecting-IP": "203.0.113.77" },
    });
    const { ctx, done } = ctxOf();
    pageStats(request, new Response("<html>", { headers: { "Content-Type": "text/html" } }), env, ctx);
    await done();
    const add = sent.find((call) => call.path === "/internal/stats/add")!;
    expect(add.method).toBe("POST");
    expect(add.body).not.toContain("203.0.113.77");
    expect(add.body).not.toContain("SecretBrowser");
    expect(sent.every((call) => call.headers.get("x-kurviq-ip") === "")).toBe(true);
    const batch = JSON.parse(add.body);
    expect(batch.c).toEqual(expect.arrayContaining([["views", "app", 1], ["views_device", "desktop", 1]]));
    expect(batch.v).toEqual({ day: dayOf(Date.now()), ...(await doPosition(KEY, `visitor\n203.0.113.77\n${ua}`, 12)) });
  });

  it("asks for the day's key once per day", async () => {
    for (let i = 0; i < 3; i++) {
      await serverBatch(env, { c: [], u: `1.2.3.${i}\nUA` });
    }
    expect(keyAnswers).toBe(1);
  });

  it("sends a relay ticket's scene as positions", async () => {
    const request = new Request("https://kurviq.com/relay/file-0123456789/ticket", { method: "POST", headers: { Origin: "https://kurviq.com" } });
    const { ctx, done } = ctxOf();
    routeStats(request, new Response("{}", { status: 200 }), env, ctx);
    await done();
    const batch = JSON.parse(sent.find((call) => call.path === "/internal/stats/add")!.body);
    expect(batch.c).toEqual([["live_sessions", "all", 1]]);
    expect(JSON.stringify(batch)).not.toContain("file-0123456789");
    expect(batch.s[0].d).toEqual(await doPosition(KEY, "scene\nfile-0123456789", 12));
  });

  it("still counts without positions when the key can't be had", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = new URL(input);
      return url.pathname === "/internal/stats/key" ? new Response("no", { status: 404 }) : new Response(null, { status: 204 });
    });
    const out = await serverBatch(env, { c: [["views", "app", 1]], u: "1.2.3.4\nUA" });
    expect(out).toEqual({ c: [["views", "app", 1]] });
  });
});

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

describe.skipIf(!BASE)("the statistics in Postgres", () => {
  const dbName = `kurviq_stats_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let admin: Sql;
  let sql: Sql;
  let now = NOW;
  const clock = () => now;

  beforeAll(async () => {
    admin = connect(BASE!, 1);
    await admin.unsafe(`create database ${dbName}`);
    const url = new URL(BASE!);
    url.pathname = `/${dbName}`;
    sql = connect(url.toString(), 4);
    await migrate(sql, path.resolve(MIGRATIONS));
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${dbName}`);
    await admin?.end();
  });

  beforeEach(async () => {
    now = NOW;
    await sql`truncate stats_hourly, stats_daily, stats_keys, stats_hll`;
  });

  const hourly = async (metric: string) =>
    (await sql<{ hour: string; dim: string; value: number }[]>`select hour, dim, value from stats_hourly where metric = ${metric} order by hour, dim`).map((r) => ({ ...r, value: Number(r.value) }));

  it("adds counts up and writes them once", async () => {
    const store = new StatsStore(sql, clock);
    store.count("views", "app");
    store.count("views", "app", 2);
    await store.flush();
    await store.flush();
    store.count("views", "app");
    await store.flush();
    expect(await hourly("views")).toEqual([{ hour: "2026-12-10T10", dim: "app", value: 4 }]);
  });

  it("keeps one key per day", async () => {
    const a = await new StatsStore(sql, clock).dayKey("2026-12-10");
    const b = await new StatsStore(sql, clock).dayKey("2026-12-10");
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect(a).toHaveLength(32);
  });

  it("closes finished periods: estimates written, registers and old keys deleted", async () => {
    const store = new StatsStore(sql, clock);
    const day = dayOf(now);
    // a fixed key: the two scenes land in different registers (checked once, no chance involved)
    await sql`insert into stats_keys (day, key) values (${day}, ${Buffer.from(KEY)})`;
    await store.scene("11111111-1111-1111-1111-111111111111");
    await store.scene("22222222-2222-2222-2222-222222222222");
    await store.scene("22222222-2222-2222-2222-222222222222");
    await store.ingest({ v: { day, idx: 7, rank: 2 }, c: [["views", "app", 1]] });
    await store.ingest({ v: { day, idx: 9, rank: 1 } });
    await store.close();
    expect(Number((await sql`select count(*) as n from stats_hll`)[0].n)).toBeGreaterThan(0);

    now = Date.parse("2026-12-10T11:00:05Z");
    await store.close();
    await store.flush();
    expect(await hourly("scenes_active")).toEqual([{ hour: "2026-12-10T10", dim: "all", value: 2 }]);
    expect(await hourly("live_sessions")).toEqual([{ hour: "2026-12-10T10", dim: "all", value: 3 }]);
    expect((await sql`select period from stats_hll where period like 'scenes_hour|%'`).length).toBe(0);

    now = Date.parse("2026-12-11T00:00:05Z");
    await store.close();
    const daily = await sql<{ metric: string; value: number }[]>`select metric, value from stats_daily where day = ${day} order by metric`;
    expect(daily.map((r) => [r.metric, Number(r.value)])).toEqual([
      ["scenes_active", 2],
      ["visitors", 2],
    ]);
    expect((await sql`select 1 from stats_hll`).length).toBe(0);
    expect((await sql`select 1 from stats_keys`).length).toBe(0);
  });

  it("answers the Worker's routes while statistics are on", async () => {
    const stop = initStats(sql, true, { close: false, now: clock });
    try {
      const key = await handleStatsRoutes(new Request("https://kurviq.com/internal/stats/key"), {} as never);
      const body = await key!.json();
      expect(body.day).toBe(dayOf(Date.now()));
      expect(Buffer.from(body.key, "base64")).toHaveLength(32);
      const add = await handleStatsRoutes(
        new Request("https://kurviq.com/internal/stats/add", { method: "POST", body: JSON.stringify({ c: [["views", "shared", 2]] }) }),
        {} as never,
      );
      expect(add!.status).toBe(204);
      countStat("scenes_created");
    } finally {
      await stop();
    }
    expect(await hourly("views")).toEqual([{ hour: "2026-12-10T10", dim: "shared", value: 2 }]);
    expect(await hourly("scenes_created")).toEqual([{ hour: "2026-12-10T10", dim: "all", value: 1 }]);
    expect(await handleStatsRoutes(new Request("https://kurviq.com/internal/stats/key"), {} as never)).toMatchObject({ status: 404 });
    expect(await handleStatsRoutes(new Request("https://kurviq.com/api/scenes"), {} as never)).toBeNull();
  });

  it("switched off, it forgets the open days' keys and registers and keeps the counters", async () => {
    await sql`insert into stats_keys (day, key) values ('2026-12-09', ${Buffer.alloc(32, 1)}) on conflict do nothing`;
    await sql`insert into stats_hll (period, idx, rank) values ('v:2026-12-09', 1, 3) on conflict do nothing`;
    const before = (await sql`select 1 from stats_hourly`).length;
    await forgetOpenDays(sql);
    expect((await sql`select 1 from stats_keys`).length).toBe(0);
    expect((await sql`select 1 from stats_hll`).length).toBe(0);
    expect((await sql`select 1 from stats_hourly`).length).toBe(before);
    const stop = initStats(sql, false, { close: false });
    await stop();
  });

  it("has the register sizes of the Stats object", () => {
    expect(HLL_BITS).toEqual({ visitors: 12, scenes_day: 12, scenes_hour: 10 });
  });
});
