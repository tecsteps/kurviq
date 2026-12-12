// Reads, writes and the Drive import of Kurviq cloud scenes after the second
// code review round (group S2):
// - the whole-scene gate weighs requests by their bytes, admits a save before
//   its body is read, and a queued read checks access again once admitted;
// - a scene's role refreshes run one at a time (an older one can't reinstall a
//   downgraded role), a reader's image check makes no room;
// - GET …/changes says when the history doesn't reach back to `since`;
// - rename and restore are one statement;
// - a Drive file's invalid entries are kept, never taken as removed, and a
//   reorder in Drive is carried;
// - malformed fractional indices are repaired, never used as a boundary;
// - images with ids like "__proto__" are found missing / inlined correctly;
// - a public snapshot is refreshed at least once a minute while edited.
//
// The Postgres part needs a Postgres where it may make a scratch database:
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
import { randomUUID } from "node:crypto";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { handleApi, refreshRoles, wholeScenes } from "../../online/server/src/api";
import { connect, migrate } from "../../online/server/src/db";
import { Gate, HttpError, oneAtATime } from "../../online/server/src/http";
import { driveFileOf } from "../../online/server/src/importApi";
import { driveChangedFields, driveStateOf, mergeChanges, splitDriveEntries, withKept } from "../../online/server/src/importRules";
import { PublicSnapshots } from "../../online/server/src/publicSnapshot";
import { fileKey, memoryBlobs } from "../../online/server/src/r2";
import { applyBatch, validIndex } from "../../online/server/src/room/core";
import { Rooms, roomStoreOf } from "../../online/server/src/room/rooms";
import { pruneHistory } from "../../online/server/src/retention";
import { renderSceneFile } from "../../online/server/src/sceneFile";
import { addFile, changeSceneRow, commitBatch, forgetUserCache, userOf } from "../../online/server/src/store";

import type { Sql } from "../../online/server/src/db";
import type { DriveState } from "../../online/server/src/importRules";
import type { El } from "../../online/server/src/room/core";

const rect = (id: string, version = 1, extra: Record<string, unknown> = {}) => ({ id, type: "rectangle", version, versionNonce: version, x: 0, ...extra }) as unknown as El;

describe("the weighted gate", () => {
  it("runs at most `budget` bytes at once (in order), one heavier run alone, and lets waiting runs hold nothing", async () => {
    const gate = new Gate(4, 8, 10);
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const run = (name: string, weight: number) =>
      gate.run(async () => {
        started.push(name);
        await new Promise<void>((resolve) => releases.set(name, resolve));
      }, weight);
    const runs = [run("a", 6), run("b", 6), run("c", 1), run("huge", 50)];
    await vi.waitFor(() => expect(started).toEqual(["a"])); // b doesn't fit next to a; c waits behind b (in order)
    releases.get("a")!();
    await vi.waitFor(() => expect(started).toEqual(["a", "b", "c"]));
    releases.get("b")!();
    releases.get("c")!();
    await vi.waitFor(() => expect(started).toEqual(["a", "b", "c", "huge"])); // heavier than the budget: alone
    releases.get("huge")!();
    await Promise.all(runs);
    expect(await gate.run(async () => "free again", 10)).toBe("free again");
  });
});

describe("oneAtATime", () => {
  it("runs a key's work in the order asked, after the one before (also when it failed)", async () => {
    const one = oneAtATime();
    const order: string[] = [];
    let release!: () => void;
    const first = one("k", async () => {
      await new Promise<void>((resolve) => (release = resolve));
      order.push("first");
      throw new Error("failed");
    });
    const second = one("k", async () => order.push("second"));
    const other = one("other", async () => order.push("other"));
    await other;
    expect(order).toEqual(["other"]);
    release();
    await expect(first).rejects.toThrow("failed");
    await second;
    expect(order).toEqual(["other", "first", "second"]);
  });
});

describe("a scene's role refreshes", () => {
  it("run one at a time: an older refresh (read before a downgrade) can't set its role after the newer one", async () => {
    const sceneId = randomUUID();
    let memberRole = "write";
    let firstLookup = true;
    let asked!: () => void;
    const firstAsked = new Promise<void>((resolve) => (asked = resolve));
    // a fake Postgres: the scene, and the member's role as it is when asked (the first answer arrives late)
    const sql = (async (strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("from scenes")) {
        return [{ id: sceneId, owner_id: "owner", link_access: "none", members_enabled: true, trashed_at: null }];
      }
      const rows = [{ role: memberRole }];
      if (firstLookup) {
        firstLookup = false;
        asked();
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      return rows;
    }) as unknown as Sql;
    const roles: Array<string | null> = [];
    const room = { userIds: () => ["member"], setRole: (_id: string, role: string | null) => roles.push(role) };
    const ctx = { sql, rooms: { peek: () => room } } as any;
    const before = refreshRoles(ctx, sceneId); // after an earlier change: reads "write", its answer arrives late
    await firstAsked;
    memberRole = "read"; // then the owner downgrades the member
    const after = refreshRoles(ctx, sceneId);
    await Promise.all([before, after]);
    expect(roles.at(-1)).toBe("read");
  });
});

describe("the Drive import: entries that are not valid elements", () => {
  const known = (stamps: Record<string, [number, number, number]>, base?: Record<string, El>): DriveState => ({ elements: stamps, appState: {}, ...(base ? { base } : {}) });

  it("are left out and counted; those with an id are kept apart", () => {
    const { elements, dropped, kept } = splitDriveEntries([rect("a"), { id: "b", type: "rectangle", version: 2 }, null, { type: "text" }, "x"]);
    expect(elements.map((el) => el.id)).toEqual(["a"]);
    expect(dropped).toBe(4);
    expect([...kept]).toEqual(["b"]);
    const file = driveFileOf(JSON.stringify({ type: "excalidraw", elements: [rect("a"), { id: "b" }], files: {} }));
    expect({ ids: file.scene.elements.map((el) => el.id), dropped: file.dropped, kept: [...file.kept] }).toEqual({ ids: ["a"], dropped: 1, kept: ["b"] });
    expect(() => driveFileOf("{}")).toThrow(HttpError);
  });

  it("are never taken as removed in Drive: the cloud's element stays, its noted stamp and base too", () => {
    const state = known({ a: [1, 1, 1], b: [1, 1, 1] }, { a: rect("a"), b: rect("b") });
    const current = new Map([["a", rect("a")], ["b", rect("b")]]);
    // b is in the file, but its entry lost its versionNonce
    const { elements, kept } = splitDriveEntries([rect("a"), { id: "b", type: "rectangle", version: 2 }]);
    expect(mergeChanges(elements, state, current, new Map(), kept)).toEqual([]);
    // without the kept ids it would have been deleted
    expect(mergeChanges(elements, state, current)).toEqual([expect.objectContaining({ fields: ["isDeleted"] })]);
    const after = withKept(driveStateOf(elements, {}, () => 1), state, kept);
    expect(after.elements.b).toEqual([1, 1, 1]);
    expect(after.base?.b).toEqual(rect("b"));
  });
});

describe("the Drive import: z-order", () => {
  it("a reorder in Drive is carried with the other properties Drive changed, and alone", () => {
    const base = rect("a", 1, { index: "a0", x: 0 });
    expect(driveChangedFields(base, rect("a", 2, { index: "a2", x: 20 })).sort((a, b) => a.localeCompare(b))).toEqual(["index", "x"]);
    expect(driveChangedFields(base, rect("a", 2, { index: "a2", x: 0 }))).toEqual(["index"]);
    expect(driveChangedFields(base, rect("a", 2, { index: "a0", x: 0 }))).toEqual([]);
    const state = { elements: { a: [1, 1, 1] as [number, number, number] }, appState: {}, base: { a: base } };
    const changes = mergeChanges([rect("a", 2, { index: "a2", x: 20 })], state, new Map([["a", base]]));
    // applied to the room: the cloud element gets Drive's x and Drive's index
    const room = { seq: 1, elements: new Map([["a", base]]), doc: {} };
    applyBatch(room, { id: "m", elements: changes }, { now: 1, stamp: () => 7 });
    expect(room.elements.get("a")).toMatchObject({ x: 20, index: "a2" });
  });
});

describe("fractional indices", () => {
  it("only well-formed keys count as valid", () => {
    for (const key of ["a0", "a1", "Zz", "b00", "a0V", "Yzz"]) {
      expect(validIndex(key)).toBe(true);
    }
    for (const key of ["z", "", "a", "a0 ", "a00", "A" + "0".repeat(26), "b0", "ä0", 5, null]) {
      expect(validIndex(key)).toBe(false);
    }
  });

  it("a batch with a malformed incoming key is repaired, not refused with an exception", () => {
    const state = { seq: 0, elements: new Map<string, El>(), doc: {} };
    const accepted = applyBatch(state, { id: "b", elements: [{ el: rect("x", 1, { index: "z" }) }, { el: rect("y") }] }, { now: 1, stamp: () => 3 });
    const indices = accepted.elements.map((el) => el.index as string);
    expect(indices.every((index) => validIndex(index))).toBe(true);
    expect(new Set(indices).size).toBe(2);
  });
});

describe("images with ids like inherited property names", () => {
  const sha = "a".repeat(64);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]);
  const image = (id: string, fileId: string) => ({ ...rect(id), type: "image", fileId }) as unknown as El;
  const state = { seq: 1, elements: new Map([["i1", image("i1", "__proto__")], ["i2", image("i2", "constructor")]]), doc: {} };

  it("are missing when Kurviq doesn't have them", async () => {
    const noRows = (async () => []) as unknown as Sql;
    const { text, missing } = await renderSceneFile({ sql: noRows, blobs: memoryBlobs() }, "s", state, "Scene");
    expect(missing.sort((a, b) => a.localeCompare(b))).toEqual(["__proto__", "constructor"]);
    expect(Object.keys(JSON.parse(text).files)).toEqual([]);
  });

  it("are carried as the file's own entries when it has them", async () => {
    const blobs = memoryBlobs();
    await blobs.put(fileKey(sha), png, "image/png");
    const rows = (async () => ["__proto__", "constructor"].map((file_id) => ({ file_id, sha256: sha, mime: "image/png", bytes: png.length }))) as unknown as Sql;
    const { text, missing } = await renderSceneFile({ sql: rows, blobs }, "s", state, "Scene");
    expect(missing).toEqual([]);
    expect(Object.keys(JSON.parse(text).files).sort((a, b) => a.localeCompare(b))).toEqual(["__proto__", "constructor"]);
  });
});

describe("a public snapshot of a scene edited without a pause", () => {
  it("is still written at least every maxWaitMs (the pause timer doesn't push it back forever)", async () => {
    vi.useFakeTimers();
    try {
      const snapshots = new PublicSnapshots({} as any, 10_000, 60_000);
      const refresh = vi.spyOn(snapshots, "refresh").mockResolvedValue(null);
      for (let second = 0; second < 150; second += 2) {
        snapshots.committed("s"); // a change every 2 s for 150 s
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(refresh.mock.calls.length).toBeGreaterThanOrEqual(2);
      snapshots.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

type Person = { sub: string; email: string; name: string | null; avatar: string | null; verified: boolean };

const requestOf = (method: string, body?: unknown) => Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: { "content-type": "application/json" } });

const responseOf = () => {
  const out = { status: 0, body: "" };
  const res = {
    writeHead(status: number) {
      out.status = status;
      return this;
    },
    setHeader() {},
    end(text?: string | Uint8Array) {
      out.body = text ? Buffer.from(text).toString() : "";
    },
  };
  return { res, out };
};

describe.skipIf(!BASE)("reads and writes in Postgres", () => {
  const dbName = `kurviq_s2_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let admin: Sql;
  let sql: Sql;
  let rooms: Rooms;
  const blobs = memoryBlobs();
  const ctx = () => ({ sql, rooms, blobs, googleApiBase: "http://google.invalid", snapshots: { refresh: async () => null } }) as any;

  beforeAll(async () => {
    admin = connect(BASE!, 1);
    await admin.unsafe(`create database ${dbName}`);
    const url = new URL(BASE!);
    url.pathname = `/${dbName}`;
    sql = connect(url.toString(), 6);
    await migrate(sql, path.resolve(MIGRATIONS));
    rooms = new Rooms((sceneId) => roomStoreOf(sql, sceneId));
    forgetUserCache();
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin?.end();
  });

  const person = (): Person => ({ sub: randomUUID(), email: `${randomUUID()}@example.test`, name: null, avatar: null, verified: true });
  const accountOf = async (who: Person) => (await userOf(sql, who)).id;
  const sceneOf = async (ownerId: string, { name = `Plan ${randomUUID().slice(0, 6)}`, trashed = false } = {}) => {
    const [row] = await sql<{ id: string }[]>`
      insert into scenes (owner_id, name, name_key, trashed_at) values (${ownerId}, ${name}, ${name.toLowerCase()}, ${trashed ? new Date() : null}) returning id`;
    return row.id;
  };
  const member = async (sceneId: string, who: Person, role: string) => {
    await sql`insert into scene_members (scene_id, user_id, email, role, accepted_at) values (${sceneId}, ${await accountOf(who)}, ${who.email}, ${role}, now())`;
  };
  const commit = async (sceneId: string, expected: number, elements: El[], daysAgo = 0) => {
    const changed = Object.fromEntries(elements.map((el) => [el.id, ["x"]]));
    const seq = await commitBatch(sql, { sceneId, expected, accepted: { elements, doc: {}, changed }, doc: {}, by: null, kind: "user", batchId: randomUUID() });
    await sql`update ops set at = now() - ${daysAgo} * interval '1 day' where scene_id = ${sceneId} and seq = ${seq}`;
    return seq;
  };
  const call = async (who: Person | null, method: string, route: string, req: any = requestOf(method)) => {
    const { res, out } = responseOf();
    try {
      await handleApi(ctx(), { user: who, ip: "" } as any, req, res as any, new URL(route, "http://kurviq"));
    } catch (error) {
      if (error instanceof HttpError) {
        return { status: error.status, body: { error: error.message, ...error.extra } as any };
      }
      throw error;
    }
    return { status: out.status, body: out.body.startsWith("{") ? JSON.parse(out.body) : out.body };
  };
  /** the whole-scene gate held by 4 runs (until released) */
  const holdGate = async () => {
    const releases: Array<() => void> = [];
    const held = Array.from({ length: 4 }, () => wholeScenes.run(() => new Promise<void>((resolve) => releases.push(resolve))));
    await vi.waitFor(() => expect(releases).toHaveLength(4));
    return async () => {
      releases.forEach((release) => release());
      await Promise.all(held);
    };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  it("a read waiting for the gate checks access again once admitted: a reader removed meanwhile gets nothing", async () => {
    const owner = person();
    const reader = person();
    const id = await sceneOf(await accountOf(owner));
    await member(id, reader, "read");
    await commit(id, 0, [rect("a")]);
    const release = await holdGate();
    const reading = call(reader, "GET", `/api/scenes/${id}`);
    await settle();
    await sql`delete from scene_members where scene_id = ${id}`;
    await commit(id, 1, [rect("secret")]);
    await release();
    expect((await reading).status).toBe(404);
    expect((await call(owner, "GET", `/api/scenes/${id}`)).status).toBe(200);
  });

  it("a save waiting for the gate hasn't read its body; once admitted it is read and saved", async () => {
    const owner = person();
    const id = await sceneOf(await accountOf(owner));
    const release = await holdGate();
    const body = JSON.stringify({ json: JSON.stringify({ type: "excalidraw", elements: [rect("a")], appState: {}, files: {} }), batch: "save-1" });
    const req = Object.assign(new PassThrough(), { method: "PUT", headers: { "content-type": "application/json", "content-length": String(body.length) } });
    const saving = call(owner, "PUT", `/api/scenes/${id}`, req);
    await settle();
    expect(req.readableFlowing).toBeNull(); // nobody listens to the body yet
    req.end(body);
    await release();
    expect(await saving).toMatchObject({ status: 200, body: { version: "1", changed: true } });
  });

  it("a save queued when its account signs out everywhere is refused (401), nothing stored", async () => {
    const owner = { ...person(), signedInAt: Date.now() - 60_000 };
    const ownerId = await accountOf(owner);
    const id = await sceneOf(ownerId);
    const release = await holdGate();
    const saving = call(owner, "PUT", `/api/scenes/${id}`, requestOf("PUT", { json: JSON.stringify({ type: "excalidraw", elements: [rect("a")], appState: {}, files: {} }), batch: "late" }));
    await settle();
    await sql`update users set signed_out_at = now() where id = ${ownerId}`;
    await release();
    expect(await saving).toMatchObject({ status: 401, body: { notConnected: true } });
    expect((await sql<{ seq: number }[]>`select seq from scenes where id = ${id}`)[0].seq).toBe(0);
  });

  it("a reader's image check reads the scene without making a room", async () => {
    const owner = person();
    const reader = person();
    const id = await sceneOf(await accountOf(owner));
    await member(id, reader, "read");
    const sha = "b".repeat(64);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9]);
    await blobs.put(fileKey(sha), png, "image/png");
    await addFile(sql, id, { file_id: "pic", sha256: sha, mime: "image/png", bytes: png.length }, null);
    await commit(id, 0, [{ ...rect("i"), type: "image", fileId: "pic" } as unknown as El]);
    expect((await call(reader, "GET", `/api/scenes/${id}/files/pic`)).status).toBe(200);
    expect(rooms.peek(id) ?? null).toBeNull();
    expect((await call(reader, "GET", `/api/scenes/${id}/files/other`)).status).toBe(404);
  });

  it("GET …/changes?since= says when the history doesn't reach back that far any more", async () => {
    const owner = person();
    const id = await sceneOf(await accountOf(owner));
    let seq = await commit(id, 0, [rect("a", 1)], 40);
    seq = await commit(id, seq, [rect("a", 2)], 40);
    seq = await commit(id, seq, [rect("a", 3)], 1);
    await pruneHistory(sql);
    expect((await call(owner, "GET", `/api/scenes/${id}/changes?since=0`)).body).toMatchObject({ pruned: true });
    expect((await call(owner, "GET", `/api/scenes/${id}/changes?since=2`)).body).toMatchObject({ pruned: false, ops: [{ version: "3" }] });
    expect((await call(owner, "GET", `/api/scenes/${id}/changes?since=${seq}`)).body).toMatchObject({ pruned: false, ops: [] });
  });

  it("rename and restore are one statement: a restore refused by the unique name leaves the name as it was", async () => {
    const owner = await accountOf(person());
    const trashed = await sceneOf(owner, { name: "Alpha", trashed: true });
    await sceneOf(owner, { name: "Beta" });
    // a rename alone of a scene in the trash to a taken name would pass (the unique name is for scenes outside the trash)
    await expect(changeSceneRow(sql, trashed, { name: "Beta", restore: true })).rejects.toMatchObject({ code: "23505" });
    const [row] = await sql<{ name: string; trashed_at: Date | null }[]>`select name, trashed_at from scenes where id = ${trashed}`;
    expect(row.name).toBe("Alpha");
    expect(row.trashed_at).not.toBeNull();
    await changeSceneRow(sql, trashed, { name: "Gamma", restore: true });
    expect((await sql<{ name: string; trashed_at: Date | null }[]>`select name, trashed_at from scenes where id = ${trashed}`)[0]).toMatchObject({ name: "Gamma", trashed_at: null });
  });
});
