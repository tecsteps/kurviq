// Usage statistics on the server (phase 6; CLAUDE.md "Usage statistics"):
// anonymous counters per UTC hour, nothing per person, in Postgres
// (stats_hourly, stats_daily; migration 006).
//
//   counted here      room joins of cloud scenes (live_sessions, and the scene
//                     into the active scenes estimate), scenes created, imports,
//                     backups written, and what the routes moved from the
//                     Worker count (sign-ins, agent tool calls, feedback, …)
//   from the Worker   page loads, public reads, relay tickets: counts, plus the
//                     visitor's and relay scenes' HLL positions computed at the
//                     edge with the day's key (./statsRoutes.ts). IP addresses
//                     and user agents never leave Cloudflare.
//
// Counts are added up in memory and written every minute (and when the
// process stops) in one statement. The estimates (visitors per day, active
// scenes per hour and day) are HyperLogLogs (./statsHll.ts): the day's random
// key (stats_keys) and the registers (stats_hll) are UNLOGGED tables that no
// backup contains (./backup.ts). When a period ends, its estimate is written
// and its registers are deleted in the same transaction; the keys of days
// that are over are deleted with it. The app process closes periods (every
// minute, at start, and with the first count of a new hour); the jobs process
// only counts.
//
// Never stored: IP addresses, user agents, account or scene ids, hashes.

import { randomBytes } from "node:crypto";

import { logSafe } from "./http";
import { HLL_BITS, dayOf, estimateOf, hourOf, periodEnd, scenePositions, validPosition } from "./statsHll";

import type { Sql } from "./db";
import type { HllPosition } from "./statsHll";

/** a batch the Worker sends (./statsRoutes.ts): counts, the visitor's position, relay scenes' positions */
export type StatsBatch = {
  c?: unknown;
  v?: unknown;
  s?: unknown;
};

/** a register to raise: "<kind>|<day or hour>", index, rank */
type Register = { period: string; idx: number; rank: number };

/** at most this many counts per batch (as the Worker's Stats object took) */
const MAX_COUNTS = 40;
/** at most this many relay scenes per batch */
const MAX_SCENES = 5;
const FLUSH_MS = 60_000;

/** a count as it may arrive: [metric, dim, n] with short strings and 1 ≤ n ≤ 1000 */
export const validCount = (value: unknown): [string, string, number] | null => {
  if (!Array.isArray(value) || value.length !== 3) {
    return null;
  }
  const [metric, dim, n] = value as [unknown, unknown, unknown];
  if (typeof metric !== "string" || typeof dim !== "string" || !metric || !dim || !Number.isInteger(n) || (n as number) < 1 || (n as number) > 1000) {
    return null;
  }
  return [metric.slice(0, 40), dim.slice(0, 40), n as number];
};

/**
 * What of a Worker's batch is taken at `now`: the counts, and the registers
 * of positions computed with today's key (any other day's are dropped: that
 * key may be gone, its estimate closed).
 */
export const batchOf = (batch: StatsBatch, now: number): { counts: Array<[string, string, number]>; registers: Register[] } => {
  const day = dayOf(now);
  const hour = hourOf(now);
  const counts = (Array.isArray(batch?.c) ? batch.c.slice(0, MAX_COUNTS) : []).map(validCount).filter((count) => count !== null);
  const registers: Register[] = [];
  const visitor = batch?.v as { day?: unknown } | undefined;
  const position = visitor?.day === day ? validPosition(visitor, "visitors") : null;
  if (position) {
    registers.push({ period: `visitors|${day}`, ...position });
  }
  for (const scene of Array.isArray(batch?.s) ? batch.s.slice(0, MAX_SCENES) : []) {
    const h = validPosition(scene?.h, "scenes_hour");
    const d = validPosition(scene?.d, "scenes_day");
    if (scene?.day === day && scene?.hour === hour && h && d) {
      registers.push({ period: `scenes_hour|${hour}`, ...h }, { period: `scenes_day|${day}`, ...d });
    }
  }
  return { counts, registers };
};

/** registers with the same period and index merged (the highest rank): one upsert can't touch a row twice */
export const mergeRegisters = (registers: Register[]) => {
  const merged = new Map<string, Register>();
  for (const register of registers) {
    const key = `${register.period}#${register.idx}`;
    const known = merged.get(key);
    if (!known || known.rank < register.rank) {
      merged.set(key, register);
    }
  }
  return [...merged.values()];
};

/** what a finished period becomes: an hourly row (scenes_hour) or a daily one */
export const estimateRow = (period: string, ranks: HllPosition[]) => {
  const [kind, at] = period.split("|");
  const value = estimateOf(kind, ranks);
  if (kind === "scenes_hour") {
    return { table: "hourly" as const, at, metric: "scenes_active", value };
  }
  return { table: "daily" as const, at, metric: kind === "visitors" ? "visitors" : "scenes_active", value };
};

/** a finished period's estimate written (the higher one when the row is there already) */
const saveEstimate = (tx: Sql, row: ReturnType<typeof estimateRow>) =>
  row.table === "hourly"
    ? tx`insert into stats_hourly (hour, metric, dim, value) values (${row.at}, ${row.metric}, 'all', ${row.value})
         on conflict (hour, metric, dim) do update set value = greatest(stats_hourly.value, excluded.value)`
    : tx`insert into stats_daily (day, metric, dim, value) values (${row.at}, ${row.metric}, 'all', ${row.value})
         on conflict (day, metric, dim) do update set value = greatest(stats_daily.value, excluded.value)`;

export class StatsStore {
  /** "<hour>\n<metric>\n<dim>" -> n, not written yet */
  private readonly pending = new Map<string, number>();
  private readonly keys = new Map<string, Promise<Uint8Array>>();
  private chain: Promise<unknown> = Promise.resolve();
  private closedAt = "";

  constructor(
    private readonly sql: Sql,
    private readonly now: () => number = Date.now,
  ) {}

  /** one thing counted in the current hour */
  count(metric: string, dim = "all", n = 1) {
    const valid = validCount([metric, dim, n]);
    if (!valid) {
      return;
    }
    const key = `${hourOf(this.now())}\n${valid[0]}\n${valid[1]}`;
    this.pending.set(key, (this.pending.get(key) ?? 0) + valid[2]);
  }

  /** the day's key: random, made on first use, deleted when the day is closed */
  dayKey(day = dayOf(this.now())): Promise<Uint8Array> {
    let key = this.keys.get(day);
    if (!key) {
      key = (async () => {
        await this.sql`insert into stats_keys (day, key) values (${day}, ${randomBytes(32)}) on conflict (day) do nothing`;
        const [row] = await this.sql<{ key: Buffer }[]>`select key from stats_keys where day = ${day}`;
        return new Uint8Array(row.key);
      })();
      key.catch(() => this.keys.delete(day));
      for (const old of this.keys.keys()) {
        if (old < day) {
          this.keys.delete(old);
        }
      }
      this.keys.set(day, key);
    }
    return key;
  }

  /** registers raised (never lowered) */
  async raise(registers: Register[]) {
    const rows = mergeRegisters(registers);
    if (!rows.length) {
      return;
    }
    await this.sql`
      insert into stats_hll ${this.sql(rows, "period", "idx", "rank")}
      on conflict (period, idx) do update set rank = greatest(stats_hll.rank, excluded.rank)`;
  }

  /** a tab joined a cloud scene's room: a live session, and the scene into this hour's and day's estimate */
  async scene(sceneId: string) {
    const now = this.now();
    this.count("live_sessions");
    const day = dayOf(now);
    const hour = hourOf(now);
    const { h, d } = await scenePositions(await this.dayKey(day), hour, sceneId);
    await this.raise([
      { period: `scenes_hour|${hour}`, ...h },
      { period: `scenes_day|${day}`, ...d },
    ]);
  }

  /** a batch from the Worker */
  async ingest(batch: StatsBatch) {
    const { counts, registers } = batchOf(batch, this.now());
    for (const [metric, dim, n] of counts) {
      this.count(metric, dim, n);
    }
    await this.raise(registers);
  }

  /** the counts so far added to stats_hourly; kept for the next try if that fails */
  async flush() {
    if (!this.pending.size) {
      return;
    }
    const rows = [...this.pending].map(([key, value]) => {
      const [hour, metric, dim] = key.split("\n");
      return { hour, metric, dim, value };
    });
    this.pending.clear();
    try {
      await this.sql`
        insert into stats_hourly ${this.sql(rows, "hour", "metric", "dim", "value")}
        on conflict (hour, metric, dim) do update set value = stats_hourly.value + excluded.value`;
    } catch (error) {
      for (const row of rows) {
        const key = `${row.hour}\n${row.metric}\n${row.dim}`;
        this.pending.set(key, (this.pending.get(key) ?? 0) + row.value);
      }
      throw error;
    }
  }

  /**
   * Finished periods: each estimate written and its registers deleted, the
   * keys of days that are over deleted, in one transaction
   */
  async close() {
    const now = this.now();
    const today = dayOf(now);
    await this.sql.begin(async (tx) => {
      const periods = await tx<{ period: string }[]>`select distinct period from stats_hll`;
      for (const { period } of periods) {
        if (HLL_BITS[period.split("|")[0]] === undefined || periodEnd(period) > now) {
          continue;
        }
        const ranks = await tx<HllPosition[]>`select idx, rank from stats_hll where period = ${period}`; // NOSONAR S9382: in order on purpose (one transaction)
        const row = estimateRow(period, ranks);
        await saveEstimate(tx, row); // NOSONAR S9382: in order on purpose (one transaction)
        await tx`delete from stats_hll where period = ${period}`; // NOSONAR S9382: in order on purpose (one transaction)
      }
      await tx`delete from stats_keys where day < ${today}`;
    });
    for (const day of this.keys.keys()) {
      if (day < today) {
        this.keys.delete(day);
      }
    }
    this.closedAt = hourOf(now);
  }

  /** closing, once per new hour (the first count of a new hour, or the timer) */
  closeIfNewHour() {
    if (this.closedAt !== hourOf(this.now())) {
      return this.serial(() => this.close());
    }
    return Promise.resolve();
  }

  /** one write at a time (flushes and closes never overlap) */
  serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => {});
    return next;
  }
}

let store: StatsStore | null = null;
let closer = false;

const warn = (what: string) => (error: unknown) => console.warn(`[stats] ${what} failed: ${logSafe((error as Error).message, 300)}`);

/** the store of this process, while statistics are on (./statsRoutes.ts) */
export const statsStore = () => store;

/** count one thing (metric, dim) in the current UTC hour */
export const countStat = (metric: string, dim = "all", n = 1) => {
  store?.count(metric, dim, n);
  if (closer) {
    store?.closeIfNewHour().catch(warn("closing"));
  }
};

/** a tab joined a cloud scene's room: live_sessions, and the scene into the active scenes estimate */
export const sceneJoined = (sceneId: string) => {
  store?.scene(sceneId).catch(warn("an active scene"));
  if (closer) {
    store?.closeIfNewHour().catch(warn("closing"));
  }
};

/**
 * Statistics switched off: the day's keys and registers go (they would
 * otherwise sit there, never closed into a daily estimate). Counters already
 * written stay.
 */
export const forgetOpenDays = async (sql: Sql) => {
  await sql.begin(async (tx) => {
    await tx`delete from stats_keys`;
    await tx`delete from stats_hll`;
  });
};

/**
 * Statistics on for this process (STATS_ENABLED=on). `close`: this process
 * closes finished periods (the app; the jobs process only counts). Returns a
 * function that writes what is pending and stops.
 */
export const initStats = (sql: Sql, enabled: boolean, { close = process.env.KURVIQ_ROLE !== "jobs", now = Date.now }: { close?: boolean; now?: () => number } = {}): (() => Promise<void>) => {
  if (!enabled) {
    store = null;
    closer = false;
    if (close) {
      void forgetOpenDays(sql).catch(warn("forgetting the open days"));
    }
    return async () => {};
  }
  const own = new StatsStore(sql, now);
  store = own;
  closer = close;
  const tick = () => {
    const closing = close ? own.serial(() => own.close()).catch(warn("closing")) : Promise.resolve();
    return closing.then(() => own.serial(() => own.flush()).catch(warn("writing")));
  };
  void tick();
  const timer = setInterval(() => void tick(), FLUSH_MS);
  timer.unref();
  return async () => {
    clearInterval(timer);
    if (store === own) {
      store = null;
      closer = false;
    }
    await tick();
  };
};

