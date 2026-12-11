// Background jobs (the `jobs` container, KURVIQ_ROLE=jobs): rows in the jobs
// table, claimed one at a time with FOR UPDATE SKIP LOCKED and a lease (the
// handler runs outside that transaction), retried with a growing wait. A
// job's `key` is unique, so scheduling the same work twice (e.g. a snapshot of
// a scene) moves the existing row instead of adding one.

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

/** schedule (or move) a job: runs at `runAfter` at the earliest (a run under way doesn't end it: it runs again) */
export const scheduleJob = async (sql: Sql, { kind, key, payload = {}, runAfter = new Date() }: { kind: string; key: string; payload?: unknown; runAfter?: Date }) => {
  await sql`
    insert into jobs (kind, key, payload, run_after) values (${kind}, ${key}, ${sql.json(payload as any)}, ${runAfter})
    on conflict (key) do update set payload = excluded.payload, run_after = excluded.run_after, attempts = 0, last_error = null, claim = null, claimed_until = null`;
};

const RETRY_WAITS_S = [30, 120, 600, 3_600, 6 * 3_600];

/** how long a run holds its job: after that (the process died) the job is due again */
export const JOB_LEASE_S = 15 * 60;

/**
 * Take and run one due job; false: nothing due. The job is claimed (a lease,
 * committed at once) and its handler runs outside any transaction, so nothing
 * waits on the job's row while it works (an account deletion removes the job
 * at once; the run's end then changes nothing). The end is noted only while
 * the row still carries this claim: a job moved meanwhile (scheduleJob) runs
 * again, one deleted stays deleted.
 */
export const runOneJob = async (ctx: JobCtx): Promise<boolean> => {
  const [job] = await ctx.sql<{ id: number; kind: string; key: string; attempts: number; payload: unknown; claim: string }[]>`
    update jobs set claim = gen_random_uuid(), claimed_until = now() + ${JOB_LEASE_S} * interval '1 second'
     where id = (
       select id from jobs where run_after <= now() and (claimed_until is null or claimed_until < now())
        order by run_after limit 1 for update skip locked)
     returning id, kind, key, attempts, payload, claim`;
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
      await ctx.sql`update jobs set run_after = ${result.again}, attempts = 0, last_error = null, claim = null, claimed_until = null where id = ${job.id} and claim = ${job.claim}`;
    } else {
      await ctx.sql`delete from jobs where id = ${job.id} and claim = ${job.claim}`;
    }
  } catch (error) {
    const wait = RETRY_WAITS_S[Math.min(job.attempts, RETRY_WAITS_S.length - 1)];
    await ctx.sql`
      update jobs set attempts = attempts + 1, last_error = ${String((error as Error).message).slice(0, 500)}, run_after = now() + ${wait} * interval '1 second',
             claim = null, claimed_until = null
       where id = ${job.id} and claim = ${job.claim}`;
    console.error(`[jobs] ${logSafe(job.kind, 50)} ${logSafe(job.key, 200)}: ${logSafe((error as Error).message)}`);
  }
  return true;
};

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
