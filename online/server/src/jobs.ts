// Background jobs (the `jobs` container, KURVIQ_ROLE=jobs): rows in the jobs
// table, taken one at a time with FOR UPDATE SKIP LOCKED, retried with a
// growing wait. A job's `key` is unique, so scheduling the same work twice
// (e.g. a snapshot of a scene) moves the existing row instead of adding one.

import { logSafe } from "./http";

import type { Sql } from "./db";
import type { BlobStore } from "./r2";

export type JobCtx = { sql: Sql; blobs: BlobStore };
/** a job; it may return when it should run again (recurring jobs), else it is done and removed */
export type JobHandler = (ctx: JobCtx, payload: any) => Promise<void | { again: Date }>;

const handlers = new Map<string, JobHandler>();

export const registerJob = (kind: string, handler: JobHandler) => {
  handlers.set(kind, handler);
};

/** schedule (or move) a job: runs at `runAfter` at the earliest */
export const scheduleJob = async (sql: Sql, { kind, key, payload = {}, runAfter = new Date() }: { kind: string; key: string; payload?: unknown; runAfter?: Date }) => {
  await sql`
    insert into jobs (kind, key, payload, run_after) values (${kind}, ${key}, ${sql.json(payload as any)}, ${runAfter})
    on conflict (key) do update set payload = excluded.payload, run_after = excluded.run_after, attempts = 0, last_error = null`;
};

const RETRY_WAITS_S = [30, 120, 600, 3_600, 6 * 3_600];

/** take and run one due job; false: nothing due */
export const runOneJob = (ctx: JobCtx): Promise<boolean> =>
  ctx.sql.begin(async (tx) => {
    const [job] = await tx<{ id: number; kind: string; key: string; attempts: number; payload: unknown }[]>`
      select id, kind, key, attempts, payload from jobs where run_after <= now() order by run_after limit 1 for update skip locked`;
    if (!job) {
      return false;
    }
    const handler = handlers.get(job.kind);
    try {
      if (!handler) {
        throw new Error(`no handler for job kind ${job.kind}`);
      }
      const result = await handler({ ...ctx }, job.payload);
      if (result) {
        await tx`update jobs set run_after = ${result.again}, attempts = 0, last_error = null where id = ${job.id}`;
      } else {
        await tx`delete from jobs where id = ${job.id}`;
      }
    } catch (error) {
      const wait = RETRY_WAITS_S[Math.min(job.attempts, RETRY_WAITS_S.length - 1)];
      await tx`update jobs set attempts = attempts + 1, last_error = ${String((error as Error).message).slice(0, 500)}, run_after = now() + ${wait} * interval '1 second' where id = ${job.id}`;
      console.error(`[jobs] ${logSafe(job.kind, 50)} ${logSafe(job.key, 200)}: ${logSafe((error as Error).message)}`);
    }
    return true;
  });

/** the jobs loop; the returned function stops it (waits for the running job) */
export const runJobs = (ctx: JobCtx) => {
  let running = true;
  let current: Promise<unknown> = Promise.resolve();
  const loop = async () => {
    while (running) {
      current = runOneJob(ctx).catch((error) => {
        console.error(`[jobs] ${logSafe((error as Error).message)}`);
        return false;
      });
      const did = await current; // NOSONAR S9382: one job at a time on purpose
      if (!did) {
        await new Promise((resolve) => setTimeout(resolve, 2_000)); // NOSONAR S9382: the loop waits before asking again
      }
    }
  };
  void loop();
  console.log("[jobs] running");
  return async () => {
    running = false;
    await current;
  };
};
