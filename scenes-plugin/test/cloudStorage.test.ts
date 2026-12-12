// Storage, backup and retention of Kurviq cloud scenes in a real Postgres
// (code review, group "storage"):
// - files-gc and an upload of the same bytes take turns per image (row lock),
//   so the job can't delete bytes the upload has just decided to reuse;
// - the history older than 30 days goes, the newest version per element, the
//   newest doc and the versions an import was merged as stay;
// - a public snapshot behind its scene is written on read when no write is on
//   its way (after a restart), and scenes that never had one cost no R2 delete;
// - a backup in parts through the Worker's blob route (a local stand-in), then
//   restored with the restore drill script, as were backups in one object.
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
// The backup case also needs age and the Postgres 17 tools (KURVIQ_PG_BIN, or
// Homebrew's postgresql@17, or PATH); without them it is skipped.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { backupOnce } from "../../online/server/src/backup";
import { connect, migrate } from "../../online/server/src/db";
import { collectFiles } from "../../online/server/src/filesGc";
import { PublicSnapshots, publicKey } from "../../online/server/src/publicSnapshot";
import { fileKey, memoryBlobs } from "../../online/server/src/r2";
import { LANDED_DAYS, pruneHistory, pruneLandedBatches } from "../../online/server/src/retention";
import { Rooms, roomStoreOf } from "../../online/server/src/room/rooms";
import { claimFile, commitBatch, createScene, landedBatches, loadState, seqOfBatch, stateAt } from "../../online/server/src/store";
import { handleBlobs } from "../../online/worker/blobs";

import type { Sql } from "../../online/server/src/db";
import type { El } from "../../online/server/src/room/core";

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));
const DRILL = fileURLToPath(new URL("../../online/server/test/restore-drill.mjs", import.meta.url));

const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), ms))]);

const scratch = async (admin: Sql, label: string) => {
  const name = `kurviq_${label}_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await admin.unsafe(`create database ${name}`);
  const url = new URL(BASE!);
  url.pathname = `/${name}`;
  return { name, url: url.toString() };
};

describe.skipIf(!BASE)("storage, backup and retention in Postgres", () => {
  let admin: Sql;
  let sql: Sql;
  let dbName: string;
  const others: string[] = [];

  beforeAll(async () => {
    admin = connect(BASE!, 1);
    const db = await scratch(admin, "storage");
    dbName = db.name;
    sql = connect(db.url, 6);
    await migrate(sql, path.resolve(MIGRATIONS));
  });

  afterAll(async () => {
    await sql?.end();
    for (const name of [dbName, ...others]) {
      await admin?.unsafe(`drop database if exists ${name} with (force)`); // NOSONAR S9382: test databases, one after the other
    }
    await admin?.end();
  });

  const user = async () =>
    (await sql<{ id: string }[]>`insert into users (google_sub, email) values (${randomUUID()}, ${`${randomUUID()}@example.test`}) returning id`)[0].id;

  const el = (id: string, version: number) => ({ id, type: "rectangle", version, versionNonce: version, x: version }) as unknown as El;

  /** a commit of the scene's next seq, `daysAgo` old */
  const commit = async (sceneId: string, expected: number, elements: El[], daysAgo: number, doc: Record<string, unknown> = {}) => {
    const changed = Object.fromEntries(elements.map((e) => [e.id, ["x"]]));
    const seq = await commitBatch(sql, { sceneId, expected, accepted: { elements, doc: doc as any, changed }, doc: doc as any, by: null, kind: "user", batchId: randomUUID() });
    await sql`update ops set at = now() - ${daysAgo} * interval '1 day' where scene_id = ${sceneId} and seq = ${seq}`;
    return seq;
  };

  describe("files-gc and an upload of the same bytes", () => {
    const sha = (n: number) => String(n).padStart(64, "0");
    const unusedFor2Days = (hash: string) => sql`insert into file_blobs (sha256, bytes, unused_since) values (${hash}, 3, now() - interval '2 days')`;

    it("an upload claiming the bytes while the job removes them waits, and then finds them gone (stores them again)", async () => {
      const hash = sha(1);
      await unusedFor2Days(hash);
      const blobs = memoryBlobs();
      await blobs.put(fileKey(hash), new Uint8Array([1, 2, 3]), "image/png");
      let release!: () => void;
      const removing = new Promise<void>((resolve) => {
        release = resolve;
      });
      let removeStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        removeStarted = resolve;
      });
      const slowBlobs = {
        ...blobs,
        remove: async (key: string) => {
          removeStarted();
          await removing;
          await blobs.remove(key);
        },
      };
      const job = collectFiles({ sql, blobs: slowBlobs } as any);
      await started;
      const claim = claimFile(sql, hash, 3);
      expect(await within(claim, 300)).toBe("waiting"); // the job holds the image's row
      release();
      await job;
      await claim;
      expect(await blobs.has(fileKey(hash))).toBe(false); // so storeImage puts the bytes again
      const [row] = await sql<{ unused_since: Date | null }[]>`select unused_since from file_blobs where sha256 = ${hash}`;
      expect(row.unused_since).not.toBeNull(); // claimed afresh: a day before the job may take it again
      expect(Date.now() - row.unused_since!.getTime()).toBeLessThan(60_000);
    });

    it("bytes claimed before the job runs stay", async () => {
      const hash = sha(2);
      await unusedFor2Days(hash);
      const blobs = memoryBlobs();
      await blobs.put(fileKey(hash), new Uint8Array([1]), "image/png");
      await claimFile(sql, hash, 1);
      await collectFiles({ sql, blobs } as any);
      expect(await blobs.has(fileKey(hash))).toBe(true);
      expect((await sql`select 1 from file_blobs where sha256 = ${hash}`).length).toBe(1);
    });

    it("an image unused for a day is removed with its row", async () => {
      const hash = sha(3);
      await unusedFor2Days(hash);
      const blobs = memoryBlobs();
      await blobs.put(fileKey(hash), new Uint8Array([1]), "image/png");
      await collectFiles({ sql, blobs } as any);
      expect(await blobs.has(fileKey(hash))).toBe(false);
      expect((await sql`select 1 from file_blobs where sha256 = ${hash}`).length).toBe(0);
    });

    it("claiming bytes a scene uses leaves them in use", async () => {
      const hash = sha(4);
      await sql`insert into file_blobs (sha256, bytes) values (${hash}, 1)`;
      await claimFile(sql, hash, 1);
      const [row] = await sql<{ unused_since: Date | null }[]>`select unused_since from file_blobs where sha256 = ${hash}`;
      expect(row.unused_since).toBeNull();
    });
  });

  describe("history retention", () => {
    it("deletes history older than 30 days but keeps what later versions and imports need", async () => {
      const scene = await createScene(sql, await user(), `history ${randomUUID()}`);
      // seq 1..4 are 40 days old, 5..6 recent
      let seq = await commit(scene.id, 0, [el("a", 1), el("b", 1), el("c", 1)], 40, { appState: { v: 1 } });
      seq = await commit(scene.id, seq, [el("a", 2), el("c", 2)], 40, { appState: { v: 2 } });
      seq = await commit(scene.id, seq, [el("a", 3)], 39);
      seq = await commit(scene.id, seq, [el("a", 4), el("c", 3)], 35, { appState: { v: 3 } });
      const before = await stateAt(sql, scene.id, 4);
      seq = await commit(scene.id, seq, [el("a", 5)], 2);
      seq = await commit(scene.id, seq, [el("b", 2)], 1, { appState: { v: 4 } });
      // an imported Drive file merged element c as version 2 (the base of its next import)
      const owner = (await sql<{ owner_id: string }[]>`select owner_id from scenes where id = ${scene.id}`)[0].owner_id;
      await sql`insert into drive_files (user_id, scene_id, drive_file_id, role, pushed_seq, drive_state)
                values (${owner}, ${scene.id}, ${randomUUID()}, 'import', 2, ${sql.json({ elements: { c: [7, 7, 2] }, appState: {} } as any)})`;

      const done = await pruneHistory(sql);
      expect(done.scenes).toBeGreaterThanOrEqual(1);

      const ops = await sql<{ seq: number }[]>`select seq from ops where scene_id = ${scene.id} order by seq`;
      expect(ops.map((op) => op.seq)).toEqual([5, 6]);
      const versions = await sql<{ id: string; seq: number }[]>`select id, seq from element_versions where scene_id = ${scene.id} order by id, seq`;
      // a: newest before 5 (seq 4) + 5; b: 1 (newest before 5) + 6; c: 4 (newest before 5) and 2 (the import's base)
      expect(versions.map((v) => `${v.id}${v.seq}`)).toEqual(["a4", "a5", "b1", "b6", "c2", "c4"]);
      const docs = await sql<{ seq: number }[]>`select seq from scene_docs where scene_id = ${scene.id} order by seq`;
      expect(docs.map((d) => d.seq)).toEqual([4, 6]);
      // the scene as it was just before the oldest change kept is complete; older ones are gone
      expect(await stateAt(sql, scene.id, 4)).toEqual(before);
      expect(await stateAt(sql, scene.id, 2)).toBeNull();
      expect((await loadState(sql, scene.id)).seq).toBe(seq);
    });

    it("an import that keeps Drive's elements (drive_state.base) needs no old cloud versions: they go, its base stays", async () => {
      const scene = await createScene(sql, await user(), `history base ${randomUUID()}`);
      let seq = await commit(scene.id, 0, [el("c", 1)], 40);
      seq = await commit(scene.id, seq, [el("c", 2)], 40);
      seq = await commit(scene.id, seq, [el("c", 3)], 35);
      await commit(scene.id, seq, [el("c", 4)], 1);
      const owner = (await sql<{ owner_id: string }[]>`select owner_id from scenes where id = ${scene.id}`)[0].owner_id;
      const driveC = { ...el("c", 7), x: 42 };
      const file = randomUUID();
      await sql`insert into drive_files (user_id, scene_id, drive_file_id, role, pushed_seq, drive_state)
                values (${owner}, ${scene.id}, ${file}, 'import', 2, ${sql.json({ elements: { c: [7, 7, 2] }, appState: {}, base: { c: driveC } } as any)})`;
      await pruneHistory(sql);
      const versions = await sql<{ seq: number }[]>`select seq from element_versions where scene_id = ${scene.id} and id = 'c' order by seq`;
      expect(versions.map((v) => v.seq)).toEqual([3, 4]); // the import's cloud version 2 is not kept for it
      const [row] = await sql<{ base: El }[]>`select drive_state -> 'base' -> 'c' as base from drive_files where drive_file_id = ${file}`;
      expect(row.base).toEqual(driveC); // the merge base of its next import
    });

    it("keeps the newest change of a scene nobody touched for 30 days, and is idempotent", async () => {
      const scene = await createScene(sql, await user(), `quiet ${randomUUID()}`);
      let seq = await commit(scene.id, 0, [el("x", 1), el("y", 1)], 60, { appState: { v: 1 } });
      seq = await commit(scene.id, seq, [el("x", 2)], 50, { appState: { v: 2 } });
      seq = await commit(scene.id, seq, [el("x", 3)], 45);
      const current = await stateAt(sql, scene.id, 3);
      await pruneHistory(sql);
      await pruneHistory(sql);
      expect((await sql<{ seq: number }[]>`select seq from ops where scene_id = ${scene.id}`).map((op) => op.seq)).toEqual([3]);
      const versions = await sql<{ id: string; seq: number }[]>`select id, seq from element_versions where scene_id = ${scene.id} order by id, seq`;
      expect(versions.map((v) => `${v.id}${v.seq}`)).toEqual(["x2", "x3", "y1"]);
      expect((await sql<{ seq: number }[]>`select seq from scene_docs where scene_id = ${scene.id}`).map((d) => d.seq)).toEqual([2]);
      expect(await stateAt(sql, scene.id, 3)).toEqual(current);
      expect(await stateAt(sql, scene.id, 2)).not.toBeNull();
      expect(await stateAt(sql, scene.id, 1)).toBeNull();
    });

    it("a batch whose change left the history is still known as landed (LANDED_DAYS), so a late tab doesn't send it again", async () => {
      const scene = await createScene(sql, await user(), `landed ${randomUUID()}`);
      const batchId = `old-${randomUUID()}`;
      const first = await commitBatch(sql, { sceneId: scene.id, expected: 0, accepted: { elements: [el("l", 1)], doc: {}, changed: { l: ["added"] } }, doc: {}, by: null, kind: "user", batchId });
      await sql`update ops set at = now() - interval '40 days' where scene_id = ${scene.id}`;
      await commit(scene.id, first, [el("l", 2)], 1);
      await pruneHistory(sql);
      expect((await sql`select 1 from ops where scene_id = ${scene.id} and batch_id = ${batchId}`).length).toBe(0);
      expect(await landedBatches(sql, scene.id, [batchId, "never-sent"])).toEqual(new Set([batchId]));
      expect(await seqOfBatch(sql, scene.id, batchId)).toBe(first);
      // kept for LANDED_DAYS, then gone too
      await pruneLandedBatches(sql, Date.now() + (LANDED_DAYS - 41) * 86_400_000);
      expect(await landedBatches(sql, scene.id, [batchId])).toEqual(new Set([batchId]));
      await pruneLandedBatches(sql, Date.now() + (LANDED_DAYS - 39) * 86_400_000);
      expect(await seqOfBatch(sql, scene.id, batchId)).toBeNull();
    });

    it("leaves recent history alone", async () => {
      const scene = await createScene(sql, await user(), `recent ${randomUUID()}`);
      let seq = await commit(scene.id, 0, [el("r", 1)], 3);
      seq = await commit(scene.id, seq, [el("r", 2)], 1);
      await pruneHistory(sql);
      expect((await sql`select 1 from ops where scene_id = ${scene.id}`).length).toBe(2);
      expect((await sql`select 1 from element_versions where scene_id = ${scene.id}`).length).toBe(2);
    });
  });

  describe("consistent reads", () => {
    /** `sql` whose first statement is followed by `between` (another connection's write) before its rows are handed back */
    const racing = (between: () => Promise<unknown>): Sql => {
      let first = true;
      const hook = (query: unknown) => {
        if (!first) {
          return query;
        }
        first = false;
        return Promise.resolve(query).then(async (rows) => {
          await between();
          return rows;
        });
      };
      const wrap = (target: any): any =>
        new Proxy(target, {
          apply: (fn, self, args) => hook(Reflect.apply(fn, self, args)),
          get: (fn, key) => (key === "begin" ? (options: string, work: (tx: unknown) => unknown) => fn.begin(options, (tx: unknown) => work(wrap(tx))) : Reflect.get(fn, key)),
        });
      return wrap(sql);
    };

    it("loadState: the seq, the elements and the doc of one moment (a commit in between isn't half seen)", async () => {
      const scene = await createScene(sql, await user(), `consistent ${randomUUID()}`);
      const seq = await commit(scene.id, 0, [el("one", 1)], 0);
      const state = await loadState(racing(() => commit(scene.id, seq, [el("two", 1)], 0, { appState: { v: 2 } })), scene.id);
      expect({ seq: state.seq, ids: [...state.elements.keys()], doc: state.doc }).toEqual({ seq, ids: ["one"], doc: {} });
      expect((await loadState(sql, scene.id)).elements.size).toBe(2);
    });

    it("stateAt: the history check and the rows read are one snapshot (a retention run in between can't leave half a drawing)", async () => {
      const scene = await createScene(sql, await user(), `consistent history ${randomUUID()}`);
      let seq = await commit(scene.id, 0, [el("a", 1), el("b", 1)], 40);
      seq = await commit(scene.id, seq, [el("a", 2)], 40);
      seq = await commit(scene.id, seq, [el("a", 3)], 1);
      const asOf1 = await stateAt(racing(() => pruneHistory(sql)), scene.id, 1);
      expect(asOf1 && [...asOf1.elements.values()].map((e) => `${e.id}${e.version}`).sort((a, b) => a.localeCompare(b))).toEqual(["a1", "b1"]);
      expect(await stateAt(sql, scene.id, 1)).toBeNull(); // pruned now
      expect(seq).toBe(3);
    });
  });

  describe("large whole saves", () => {
    it("20,000 changed elements land as one commit (inserts in slices within one transaction)", async () => {
      const owner = await user();
      const scene = await createScene(sql, owner, `large ${randomUUID()}`);
      const rooms = new Rooms((sceneId) => roomStoreOf(sql, sceneId));
      const many = Array.from({ length: 20_000 }, (_, i) => ({ id: `e${i}`, type: "rectangle", version: 1, versionNonce: 1, x: i, y: 0, width: 10, height: 10 }));
      const saved = await rooms.get(scene.id).submitWhole({ elements: many }, "whole-20k", undefined, { by: owner, role: "owner", email: null });
      expect(saved.seq).toBe(1);
      const [{ elements, versions, ops }] = await sql<{ elements: number; versions: number; ops: number }[]>`
        select (select count(*)::int from elements where scene_id = ${scene.id}) as elements,
               (select count(*)::int from element_versions where scene_id = ${scene.id}) as versions,
               (select count(*)::int from ops where scene_id = ${scene.id}) as ops`;
      expect({ elements, versions, ops }).toEqual({ elements: 20_000, versions: 20_000, ops: 1 });
      expect((await loadState(sql, scene.id)).elements.size).toBe(20_000);
      rooms.drop(scene.id);
    }, 120_000);

    it("a slice failing half-way stores nothing (the scene's seq, elements, versions and op stay as they were)", async () => {
      const scene = await createScene(sql, await user(), `large failing ${randomUUID()}`);
      const elements = Array.from({ length: 12_000 }, (_, i) => el(`f${i}`, 1));
      elements[11_000] = { ...elements[11_000], version: "not a number" as unknown as number }; // in the third slice
      const changed = Object.fromEntries(elements.map((e) => [e.id, ["added"]]));
      await expect(commitBatch(sql, { sceneId: scene.id, expected: 0, accepted: { elements, doc: {}, changed }, doc: {}, by: null, kind: "user", batchId: "fails" })).rejects.toBeTruthy();
      const [{ seq, rows, versions, ops }] = await sql<{ seq: number; rows: number; versions: number; ops: number }[]>`
        select (select seq from scenes where id = ${scene.id}) as seq,
               (select count(*)::int from elements where scene_id = ${scene.id}) as rows,
               (select count(*)::int from element_versions where scene_id = ${scene.id}) as versions,
               (select count(*)::int from ops where scene_id = ${scene.id}) as ops`;
      expect({ seq, rows, versions, ops }).toEqual({ seq: 0, rows: 0, versions: 0, ops: 0 });
    }, 60_000);
  });

  describe("public snapshots", () => {
    const roomsOf = (db: Sql) => ({ get: (id: string) => ({ current: () => loadState(db, id) }) }) as any;

    it("a snapshot behind its scene with no write on its way (a restart) is written on read", async () => {
      const scene = await createScene(sql, await user(), `public ${randomUUID()}`);
      await sql`update scenes set link_access = 'read' where id = ${scene.id}`;
      const blobs = memoryBlobs();
      const snapshots = new PublicSnapshots({ sql, rooms: roomsOf(sql), blobs }, 60_000);
      const seq = await commit(scene.id, 0, [el("p", 1)], 0);
      expect(await snapshots.refresh(scene.id)).toBe(seq);
      await commit(scene.id, seq, [el("p", 2)], 0); // the process stopped before its timer wrote this one
      const fresh = new PublicSnapshots({ sql, rooms: roomsOf(sql), blobs }, 60_000);
      const read = await fresh.read(scene.id);
      expect(read?.seq).toBe(seq + 1);
      expect(JSON.parse(new TextDecoder().decode(read!.bytes)).elements[0].version).toBe(2);
      fresh.stop();
      snapshots.stop();
    });

    it("a write on its way (the timer) is waited for, not done on read", async () => {
      const scene = await createScene(sql, await user(), `pending ${randomUUID()}`);
      await sql`update scenes set link_access = 'read' where id = ${scene.id}`;
      const blobs = memoryBlobs();
      const snapshots = new PublicSnapshots({ sql, rooms: roomsOf(sql), blobs }, 60_000);
      const seq = await commit(scene.id, 0, [el("q", 1)], 0);
      await snapshots.refresh(scene.id);
      await commit(scene.id, seq, [el("q", 2)], 0);
      snapshots.committed(scene.id);
      expect((await snapshots.read(scene.id))?.seq).toBe(seq);
      snapshots.stop();
    });

    it("a scene that never had a snapshot costs no R2 delete; one that had is removed", async () => {
      const scene = await createScene(sql, await user(), `private ${randomUUID()}`);
      const blobs = memoryBlobs();
      const remove = vi.spyOn(blobs, "remove");
      const snapshots = new PublicSnapshots({ sql, rooms: roomsOf(sql), blobs }, 60_000);
      expect(await snapshots.refresh(scene.id)).toBeNull();
      expect(remove).not.toHaveBeenCalled();
      await sql`update scenes set link_access = 'read' where id = ${scene.id}`;
      await snapshots.refresh(scene.id);
      await sql`update scenes set link_access = 'none' where id = ${scene.id}`;
      await snapshots.refresh(scene.id);
      expect(remove).toHaveBeenCalledWith(publicKey(scene.id));
      expect(blobs.keys()).not.toContain(publicKey(scene.id));
      snapshots.stop();
    });

    it("a first snapshot that reached R2 without its seq being noted is still removed when the scene turns private", async () => {
      const scene = await createScene(sql, await user(), `unsure ${randomUUID()}`);
      await sql`update scenes set link_access = 'read' where id = ${scene.id}`;
      await commit(scene.id, 0, [el("u", 1)], 0);
      const blobs = memoryBlobs();
      const put = blobs.put.bind(blobs);
      // the object lands, but the answer is lost (or the database update after it fails)
      vi.spyOn(blobs, "put").mockImplementationOnce(async (...args: Parameters<typeof blobs.put>) => {
        await put(...args);
        throw new Error("answer lost");
      });
      const snapshots = new PublicSnapshots({ sql, rooms: roomsOf(sql), blobs }, 60_000);
      await expect(snapshots.refresh(scene.id)).rejects.toThrow("answer lost");
      expect(blobs.keys()).toContain(publicKey(scene.id));
      await sql`update scenes set link_access = 'none' where id = ${scene.id}`;
      await snapshots.refresh(scene.id);
      expect(blobs.keys()).not.toContain(publicKey(scene.id));
      expect((await sql<{ public_seq: number | null }[]>`select public_seq from scenes where id = ${scene.id}`)[0].public_seq).toBeNull();
      snapshots.stop();
    });
  });

  // ---- the backup in parts, restored by the drill ----

  /** a directory whose pg_dump is Postgres 17 (null: none) */
  const pgBin = () => {
    for (const dir of [process.env.KURVIQ_PG_BIN, "/opt/homebrew/opt/postgresql@17/bin", ""]) {
      try {
        const version = execFileSync(dir ? path.join(dir, "pg_dump") : "pg_dump", ["--version"], { encoding: "utf8" }); // NOSONAR S4036: a test looking for the local tools
        if (dir !== undefined && / 17\./.test(version)) return dir;
      } catch {
        // not here
      }
    }
    return null;
  };
  const hasAge = () => {
    try {
      execFileSync("age", ["--version"]); // NOSONAR S4036: a test looking for the local tools
      return true;
    } catch {
      return false;
    }
  };
  const bin = BASE ? pgBin() : null;
  const ready = bin !== null && hasAge();

  /** the Worker's blob route over an in-memory bucket, and Cloudflare's R2 API for the drill (list, get) */
  const standIn = async (secret: string) => {
    const objects = new Map<string, Uint8Array>();
    const bucket = {
      head: async (key: string) => (objects.has(key) ? {} : null),
      get: async (key: string) => (objects.has(key) ? { body: new Blob([objects.get(key)!]).stream(), httpMetadata: {} } : null),
      put: async (key: string, body: Uint8Array) => {
        objects.set(key, Uint8Array.from(body));
      },
      delete: async (key: string) => {
        objects.delete(key);
      },
    };
    const r2Api = (url: URL, res: http.ServerResponse) => {
      const key = decodeURIComponent(url.pathname.slice("/r2/objects/".length));
      if (url.pathname === "/r2/objects") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const result = [...objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ key: k }));
        res.end(JSON.stringify({ success: true, result, result_info: { is_truncated: false } }));
      } else if (objects.has(key)) {
        res.end(Buffer.from(objects.get(key)!));
      } else {
        res.writeHead(404).end();
      }
    };
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", async () => {
        const url = new URL(req.url!, "http://127.0.0.1");
        if (url.pathname.startsWith("/r2/")) {
          r2Api(url, res);
          return;
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (name.startsWith("x-kurviq-") || name === "content-type") headers.set(name, String(value));
        }
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const answer = await handleBlobs(new Request(url, { method: req.method, headers, body }), { EDGE_SECRET: secret, BACKUPS: bucket as any }, url);
        res.writeHead(answer!.status).end(Buffer.from(await answer!.arrayBuffer()));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    return { objects, origin: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) };
  };

  const runDrill = (env: Record<string, string>) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(process.execPath, [DRILL], { env: { ...process.env, ...env } });
      let out = "";
      const collect = (chunk: Buffer) => {
        out += chunk.toString();
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.on("close", (code) => resolve({ code, out }));
    });

  it.skipIf(!ready)("a backup in parts, its manifest last, restored by the drill; a backup in one object too", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kurviq-backup-test-"));
    const secret = "test-edge-secret";
    const stand = await standIn(secret);
    const saved = { PGHOST: process.env.PGHOST, PGPORT: process.env.PGPORT, PGUSER: process.env.PGUSER, PGPASSWORD: process.env.PGPASSWORD, PGDATABASE: process.env.PGDATABASE, PATH: process.env.PATH };
    try {
      const keyFile = path.join(dir, "key.txt");
      execFileSync("age-keygen", ["-o", keyFile], { stdio: "ignore" }); // NOSONAR S4036: local tools
      const identity = readFileSync(keyFile, "utf8").split("\n").find((line) => line.startsWith("AGE-SECRET-KEY-"))!;
      const recipient = execFileSync("age-keygen", ["-y", keyFile], { encoding: "utf8" }).trim(); // NOSONAR S4036: local tools
      // something to find in the restored database
      const scene = await createScene(sql, await user(), `backed up ${randomUUID()}`);
      await commit(scene.id, 0, [el("k", 1)], 0);
      const url = new URL(BASE!);
      const target = (db: string) => ({ PGHOST: url.hostname, PGPORT: url.port, PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: db });
      Object.assign(process.env, target(dbName), bin ? { PATH: `${bin}:${process.env.PATH}` } : {});

      // one backup in parts of 16 KiB (the dump is bigger: several parts)
      const now = new Date();
      const key = await backupOnce(sql, { origin: stand.origin, secret, recipient }, now, 16 * 1024);
      const prefix = key.replace(/\/manifest\.json$/, "");
      const parts = [...stand.objects.keys()].filter((k) => k.startsWith(prefix + "/") && k.endsWith(".age"));
      expect(parts.length).toBeGreaterThan(1);
      const manifest = JSON.parse(new TextDecoder().decode(stand.objects.get(key)));
      expect(manifest.parts.map((p: { key: string }) => p.key)).toEqual(parts.sort((a, b) => a.localeCompare(b)));
      expect((await sql`select 1 from backups_done where key = ${key}`).length).toBe(1);

      // a backup as written before (one object), three days older: restored when chosen (BACKUP), without a freshness check
      const older = new Date(now.getTime() - 3 * 86_400_000).toISOString();
      const legacyPrefix = `db/${older.slice(0, 4)}/${older.slice(5, 7)}/${older.slice(8, 10)}/${older.slice(11, 13)}${older.slice(14, 16)}`;
      const dumpFile = path.join(dir, "legacy.dump");
      execFileSync(path.join(bin!, "pg_dump"), ["--format=custom", "--no-owner", "--no-privileges", "-f", dumpFile]); // NOSONAR S4036: local tools
      stand.objects.set(`${legacyPrefix}.dump.age`, execFileSync("age", ["-r", recipient, dumpFile])); // NOSONAR S4036: local tools

      const drillEnv = { CLOUDFLARE_API_TOKEN: "test", CLOUDFLARE_ACCOUNT_ID: "test", AGE_IDENTITY: identity, R2_API_BASE: `${stand.origin}/r2` };
      for (const backup of [undefined, legacyPrefix]) {
        const db = await scratch(admin, "restore"); // NOSONAR S9382: one restore after the other
        others.push(db.name);
        const result = await runDrill({ ...drillEnv, ...target(db.name), ...(backup ? { BACKUP: backup } : {}) }); // NOSONAR S9382: one restore after the other
        expect(result.out).toContain("[drill] ok");
        expect(result.out).toContain(backup ? `${backup}.dump.age` : key);
        const restored = connect(db.url, 1);
        expect((await restored`select name from scenes where id = ${scene.id}`)[0]?.name).toBe(scene.name); // NOSONAR S9382: checked per restore
        await restored.end(); // NOSONAR S9382: closed per restore
      }

      // a part that isn't the one the manifest names: the drill refuses the backup
      stand.objects.set(parts[1], new Uint8Array([1, 2, 3]));
      const broken = await scratch(admin, "restore");
      others.push(broken.name);
      const refused = await runDrill({ ...drillEnv, ...target(broken.name) });
      expect(refused.code).not.toBe(0);
      expect(refused.out).toContain("not the part the manifest names");
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await stand.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
