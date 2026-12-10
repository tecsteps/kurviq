// The Drive backup's rows in a real Postgres (online/server/src/driveBackupStore.ts):
// per-scene failures and parking, the scan skipping waiting / parked scenes,
// the token deleted only when it is still the one the job used, a sealed
// token sealed again after a key rotation, the folder stored by the first of
// two workers, and a scene deleted for good that can't be noted.
//
// Needs a Postgres where it may make a scratch database (dropped afterwards):
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
// Without it the file is skipped (the jobs' logic is covered by driveBackup.test.ts).
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { connect, migrate } from "../../online/server/src/db";
import { DriveProblem, PARK_AFTER } from "../../online/server/src/driveBackupRules";
import { accountOf, scheduleDue, sqlBackupDb, stuckScenes, turnOn } from "../../online/server/src/driveBackupStore";

import type { Sql } from "../../online/server/src/db";

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

describe.skipIf(!BASE)("the backup's rows in Postgres", () => {
  const dbName = `kurviq_backup_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let admin: Sql;
  let sql: Sql;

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
    await admin?.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin?.end();
  });

  /** a user with the backup on (token `sealed`) and a scene */
  const world = async (sealed = "v1.old") => {
    const [user] = await sql<{ id: string }[]>`insert into users (google_sub, email) values (${randomUUID()}, ${`${randomUUID()}@example.test`}) returning id`;
    const scene = async (name: string, seq = 1) =>
      (await sql<{ id: string }[]>`insert into scenes (owner_id, name, name_key, seq, updated_at) values (${user.id}, ${name}, ${name.toLowerCase()}, ${seq}, now() - interval '1 hour') returning id`)[0].id;
    await turnOn(sql, user.id, sealed);
    return { userId: user.id, scene };
  };
  const quick = { quietMs: 0, maxMs: 0 };
  const jobsOf = async (sceneId: string) => (await sql`select 1 from jobs where key = ${`drive-backup:${sceneId}`}`).length;
  const clearJobs = () => sql`delete from jobs where kind = 'drive-backup'`;

  it("keeps a refused scene's failures apart from the account's, waits, parks, and the scan skips it", async () => {
    const db = sqlBackupDb(sql);
    const { userId, scene } = await world();
    const big = await scene("Big");
    const other = await scene("Other");
    const refused = new DriveProblem("other", "Request Too Large", 413);
    let previous = 0;
    for (let round = 1; round < PARK_AFTER; round++) {
      const again = await db.recordSceneProblem(userId, { id: big, seq: 1 }, refused); // NOSONAR S9382: rounds in order
      await db.recordSuccess(userId, other); // NOSONAR S9382: another scene written meanwhile
      const state = await db.sceneStateOf(big); // NOSONAR S9382: rounds in order
      expect(state).toMatchObject({ failures: round, parkedSeq: null });
      expect(again!.getTime()).toBeGreaterThan(previous);
      previous = again!.getTime();
    }
    await clearJobs();
    await scheduleDue(sql, quick);
    expect(await jobsOf(big)).toBe(0); // waiting
    expect(await jobsOf(other)).toBe(1);
    expect(await db.recordSceneProblem(userId, { id: big, seq: 1 }, refused)).toBeNull();
    expect(await db.sceneStateOf(big)).toMatchObject({ failures: PARK_AFTER, parkedSeq: 1, retryAfter: null });
    expect(await stuckScenes(sql, userId)).toEqual([expect.objectContaining({ id: big, name: "Big", parked: true, message: "Request Too Large" })]);
    await clearJobs();
    await scheduleDue(sql, quick);
    expect(await jobsOf(big)).toBe(0); // parked at this version
    await sql`update scenes set seq = 2 where id = ${big}`;
    await scheduleDue(sql, quick);
    expect(await jobsOf(big)).toBe(1); // changed: tried again
    expect((await accountOf(sql, userId))!.failures).toBe(0);
    // "Try again now" (turned on again) forgets the scene's failures
    await turnOn(sql, userId, "v1.old");
    expect(await db.sceneStateOf(big)).toBeNull();
  });

  it("deletes the token only while it is still the one the job used", async () => {
    const db = sqlBackupDb(sql);
    const { userId } = await world("v1.old");
    await turnOn(sql, userId, "v1.new"); // turned on again while a job ran with v1.old
    const revoked = new DriveProblem("revoked", "Token has been expired or revoked.", 400);
    const again = await db.recordProblem(userId, revoked, "v1.old");
    expect(again).toBeInstanceOf(Date);
    expect(await accountOf(sql, userId)).toMatchObject({ sealed: "v1.new", errorKind: null });
    expect(await db.recordProblem(userId, revoked, "v1.new")).toBeNull();
    expect(await accountOf(sql, userId)).toMatchObject({ sealed: null, errorKind: "revoked" });
  });

  it("keeps the token on a key problem, and stores a token sealed again only over the one it replaces", async () => {
    const db = sqlBackupDb(sql);
    const { userId } = await world("v1.old");
    await db.recordProblem(userId, new DriveProblem("server", "doesn't open"), "v1.old");
    expect(await accountOf(sql, userId)).toMatchObject({ sealed: "v1.old", errorKind: "server" });
    await db.resealed(userId, "v1.other", "v1.rotated");
    expect((await accountOf(sql, userId))!.sealed).toBe("v1.old");
    await db.resealed(userId, "v1.old", "v1.rotated");
    expect((await accountOf(sql, userId))!.sealed).toBe("v1.rotated");
  });

  it("stores the folder of the first worker; the second one's is discarded", async () => {
    const db = sqlBackupDb(sql);
    const { userId } = await world();
    const discarded: string[] = [];
    let first: Promise<{ folderId: string; replaced: boolean }> | null = null;
    const second = await db.folder(
      userId,
      async () => false,
      async () => {
        // the other worker finishes first, while this one waits for Google (no row is locked meanwhile)
        first = db.folder(userId, async () => false, async () => "folderA", async (id) => discarded.push(id));
        await first;
        return "folderB";
      },
      async (id) => discarded.push(id),
    );
    expect(await first).toEqual({ folderId: "folderA", replaced: false });
    expect(second).toEqual({ folderId: "folderA", replaced: false });
    expect(discarded).toEqual(["folderB"]);
    expect((await accountOf(sql, userId))!.folderId).toBe("folderA");
  });

  it("can't note a file of a scene deleted meanwhile", async () => {
    const db = sqlBackupDb(sql);
    const { userId, scene } = await world();
    const gone = await scene("Gone");
    await sql`delete from scenes where id = ${gone}`;
    await expect(db.saveFile(userId, gone, { driveFileId: "f", pushedSeq: 1, pushedMd5: "m", pushedName: "Gone", pushedTrashed: false })).rejects.toThrow();
    expect(await db.recordSceneProblem(userId, { id: gone, seq: 1 }, new DriveProblem("other", "x"))).toBeInstanceOf(Date); // noted nowhere, no error
  });
});
