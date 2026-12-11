// The quotas checked and written in one step per account (online/server/src/store.ts
// createSceneWithin, addFileWithin) in a real Postgres: parallel requests at
// the limit can't each see room for one more.
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { connect, migrate } from "../../online/server/src/db";
import { addFileWithin, createSceneWithin } from "../../online/server/src/store";

import type { Sql } from "../../online/server/src/db";

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

describe.skipIf(!BASE)("quotas in Postgres", () => {
  const dbName = `kurviq_quota_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let admin: Sql;
  let sql: Sql;

  beforeAll(async () => {
    admin = connect(BASE!, 1);
    await admin.unsafe(`create database ${dbName}`);
    const url = new URL(BASE!);
    url.pathname = `/${dbName}`;
    sql = connect(url.toString(), 8);
    await migrate(sql, path.resolve(MIGRATIONS));
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin?.end();
  });

  const user = async () =>
    (await sql<{ id: string }[]>`insert into users (google_sub, email) values (${randomUUID()}, ${`${randomUUID()}@example.test`}) returning id`)[0].id;

  it("makes no more scenes than the account may keep, however many requests come at once", async () => {
    const owner = await user();
    const made = await Promise.all(Array.from({ length: 12 }, (_, i) => createSceneWithin(sql, owner, `Scene ${i}`, 5)));
    expect(made.filter(Boolean)).toHaveLength(5);
    expect((await sql`select 1 from scenes where owner_id = ${owner}`).length).toBe(5);
  });

  it("stores no more image bytes than a scene and an account may hold; a refused image is left for files-gc", async () => {
    const owner = await user();
    const [scene] = await sql<{ id: string; owner_id: string }[]>`insert into scenes (owner_id, name, name_key) values (${owner}, 'Pics', 'pics') returning id, owner_id`;
    const limits = { sceneBytes: 300, userBytes: 10_000 };
    const file = (i: number) => ({ file_id: `f${i}`, sha256: randomUUID().replaceAll("-", "").padEnd(64, "0"), mime: "image/png", bytes: 100 });
    const files = Array.from({ length: 8 }, (_, i) => file(i));
    const answers = await Promise.all(files.map((one) => addFileWithin(sql, scene, one, owner, limits)));
    expect(answers.filter((answer) => answer === null)).toHaveLength(3);
    expect(answers.filter((answer) => answer === "scene")).toHaveLength(5);
    expect(Number((await sql<{ bytes: number }[]>`select bytes from scenes where id = ${scene.id}`)[0].bytes)).toBe(300);
    const refused = files.filter((_, i) => answers[i] === "scene").map((one) => one.sha256);
    expect((await sql`select 1 from file_blobs where sha256 in ${sql(refused)} and unused_since is not null`).length).toBe(5);
    // the same image again: already there, nothing to refuse
    const kept = files[answers.indexOf(null)];
    expect(await addFileWithin(sql, scene, kept, owner, limits)).toBeNull();

    const [other] = await sql<{ id: string; owner_id: string }[]>`insert into scenes (owner_id, name, name_key) values (${owner}, 'More', 'more') returning id, owner_id`;
    expect(await addFileWithin(sql, other, file(20), owner, { sceneBytes: 300, userBytes: 350 })).toBe("account");
  });
});
