// Jobs claimed with a lease (online/server/src/jobs.ts, migration 008_security_review) in a
// real Postgres: a running job holds no row lock, so deleting an account while
// its Drive backup job runs finishes at once (before the lease, the job's open
// claim transaction and the deletion waited on each other across two
// connections, a deadlock Postgres couldn't see); the run's end then changes
// nothing. A job moved while it runs runs again; a run that died is taken
// again after its lease.
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { deleteAccountRows } from "../../online/server/src/accountStore";
import { connect, migrate } from "../../online/server/src/db";
import { registerJob, runOneJob, scheduleJob } from "../../online/server/src/jobs";
import { memoryBlobs } from "../../online/server/src/r2";

import type { Sql } from "../../online/server/src/db";

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms))]);

describe.skipIf(!BASE)("jobs with a lease in Postgres", () => {
  const dbName = `kurviq_jobs_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let admin: Sql;
  let sql: Sql;

  beforeAll(async () => {
    admin = connect(BASE!, 1);
    await admin.unsafe(`create database ${dbName}`);
    const url = new URL(BASE!);
    url.pathname = `/${dbName}`;
    sql = connect(url.toString(), 6);
    await migrate(sql, path.resolve(MIGRATIONS));
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin?.end();
  });

  const ctx = () => ({ sql, blobs: memoryBlobs() });

  it("an account deleted while its backup job runs: the deletion doesn't wait, the job's end changes nothing", async () => {
    const [user] = await sql<{ id: string }[]>`insert into users (google_sub, email) values (${randomUUID()}, ${`${randomUUID()}@example.test`}) returning id`;
    const [scene] = await sql<{ id: string }[]>`insert into scenes (owner_id, name, name_key) values (${user.id}, 'Plan', 'plan') returning id`;
    await sql`insert into drive_accounts (user_id, sealed_refresh_token, backup) values (${user.id}, 'v1.sealed', 'own')`;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    let wrote: unknown = null;
    registerJob("test-backup", async ({ sql: db }, payload) => {
      started = true;
      await gate;
      // what a backup job writes at its end (a row referencing the account and the scene)
      try {
        await db`
          insert into drive_backup_scenes (scene_id, user_id, failures) select ${payload.scene}, ${payload.user}, 1
           where exists (select 1 from scenes where id = ${payload.scene})`;
        wrote = "ok";
      } catch (error) {
        wrote = error;
      }
    });
    await scheduleJob(sql, { kind: "test-backup", key: `drive-backup:${scene.id}`, payload: { user: user.id, scene: scene.id } });
    const run = runOneJob(ctx());
    for (let i = 0; i < 100 && !started; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20)); // NOSONAR S9382: polling in order on purpose
    }
    expect(started).toBe(true);
    // the job is claimed, not locked: the deletion goes through while it runs
    expect((await sql`select 1 from jobs where key = ${`drive-backup:${scene.id}`} and claim is not null`).length).toBe(1);
    expect(await within(deleteAccountRows(sql, user.id), 5_000)).toBeTruthy();
    release();
    expect(await within(run, 5_000)).toBe(true);
    expect(wrote).toBe("ok"); // nothing to write any more: the scene is gone
    expect((await sql`select 1 from jobs where key = ${`drive-backup:${scene.id}`}`).length).toBe(0);
    expect((await sql`select 1 from drive_backup_scenes where user_id = ${user.id}`).length).toBe(0);
  });

  it("a job moved while it runs runs again; a run that died is taken again after its lease; errors wait and are noted", async () => {
    let runs = 0;
    let moveWhileRunning = true;
    registerJob("test-moved", async ({ sql: db }) => {
      runs++;
      if (moveWhileRunning) {
        moveWhileRunning = false;
        await scheduleJob(db, { kind: "test-moved", key: "test-moved" });
      }
    });
    await scheduleJob(sql, { kind: "test-moved", key: "test-moved" });
    expect(await runOneJob(ctx())).toBe(true);
    expect((await sql`select claim from jobs where key = 'test-moved'`)[0]).toEqual({ claim: null });
    expect(await runOneJob(ctx())).toBe(true);
    expect(runs).toBe(2);
    expect((await sql`select 1 from jobs where key = 'test-moved'`).length).toBe(0);

    // a claim whose run died: not taken before its lease ends, then again
    registerJob("test-died", async () => {});
    await scheduleJob(sql, { kind: "test-died", key: "test-died" });
    await sql`update jobs set claim = gen_random_uuid(), claimed_until = now() + interval '1 hour' where key = 'test-died'`;
    expect(await runOneJob(ctx())).toBe(false);
    await sql`update jobs set claimed_until = now() - interval '1 second' where key = 'test-died'`;
    expect(await runOneJob(ctx())).toBe(true);
    expect((await sql`select 1 from jobs where key = 'test-died'`).length).toBe(0);

    registerJob("test-fails", async () => {
      throw new Error("Drive said no");
    });
    await scheduleJob(sql, { kind: "test-fails", key: "test-fails" });
    expect(await runOneJob(ctx())).toBe(true);
    const [failed] = await sql<{ attempts: number; last_error: string; claim: string | null; later: boolean }[]>`
      select attempts, last_error, claim, run_after > now() + interval '20 seconds' as later from jobs where key = 'test-fails'`;
    expect(failed).toEqual({ attempts: 1, last_error: "Drive said no", claim: null, later: true });
  });
});
