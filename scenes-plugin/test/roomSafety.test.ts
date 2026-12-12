// The cloud scene room's safety rules (online/server/src/room/*, live.ts,
// scenesJson.ts): whole saves above the live batch limit, saves that would
// erase a drawing, index repair within one batch, text Postgres can't store,
// deleted content kept from readers, the member cap under concurrent joins,
// one query for a reconnect's batches, outgoing backpressure, and the
// account's sockets closed when it signs out everywhere. With KURVIQ_TEST_PG
// (a scratch database) also the store's side.
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
import { EventEmitter } from "node:events";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { connect, migrate } from "../../online/server/src/db";
import { tokenKeysOf } from "../../online/server/src/driveToken";
import { attachSocket, BACKPRESSURE, backpressure, drainOf, sent, tooManyElements } from "../../online/server/src/live";
import { applyBatch, batchOfScene, BatchRefused, LIMITS, mergeDoc, tombstone, unstorable } from "../../online/server/src/room/core";
import { MAX_MEMBER_SOCKETS, Room } from "../../online/server/src/room/room";
import { isDataError, Rooms, roomStoreOf } from "../../online/server/src/room/rooms";
import { parseSceneJson, saveBaseOf, usesFile } from "../../online/server/src/scenesJson";
import { createSession, findSession } from "../../online/server/src/sessions";
import { handleSignIn } from "../../online/server/src/signIn";
import { createScene, landedBatches } from "../../online/server/src/store";

import type { Config } from "../../online/server/src/config";
import type { Sql } from "../../online/server/src/db";
import type { El, SceneState } from "../../online/server/src/room/core";
import type { Conn, RoomStore } from "../../online/server/src/room/room";
import type { Role } from "../../online/server/src/store";

const rect = (id: string, extra: Partial<El> = {}): El => ({ id, type: "rectangle", x: 0, y: 0, width: 10, height: 10, version: 1, versionNonce: 1, index: null, ...extra });

const memoryStore = (elements: El[] = []) => {
  const state: SceneState = { seq: 0, elements: new Map(elements.map((e) => [e.id, e])), doc: {} };
  const batches = new Map<string, number>();
  const store: RoomStore = {
    load: async () => ({ seq: state.seq, elements: new Map(state.elements), doc: state.doc }),
    commit: async ({ batchId }) => {
      state.seq += 1;
      batches.set(batchId, state.seq);
      return state.seq;
    },
    seqOfBatch: vi.fn(async (batchId: string) => batches.get(batchId) ?? null),
    landed: vi.fn(async (ids: readonly string[]) => new Set(ids.filter((id) => batches.has(id)))),
    changedSince: async () => [],
  };
  return { store, batches };
};

const conn = (id: string, role: Role = "write", userId = `u-${id}`) => {
  const sent: any[] = [];
  const closed: Array<[number, string]> = [];
  const c: Conn = {
    id,
    person: { id, userId, name: id, avatar: null, color: "#000", role },
    email: `${id}@example.com`,
    send: (message) => sent.push(structuredClone(message)),
    close: (code, reason) => closed.push([code, reason]),
    isOpen: () => closed.length === 0,
  };
  return { c, sent, closed };
};

/** a WebSocket as the ws package has it, enough for attachSocket */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: any[] = [];
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
  say(message: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
}

const who = { by: "u-w", role: "write" as const, email: "w@example.com" };
const opts = { now: 1_000, stamp: () => 7 };

describe("batch limits: live updates only", () => {
  it("takes a whole save of more than 5,000 changed elements, refuses such a live update", async () => {
    const { store } = memoryStore();
    const room = new Room("s", store);
    const many = Array.from({ length: LIMITS.elementsPerBatch + 1_000 }, (_, i) => rect(`e${i}`));
    const saved = await room.submitWhole({ elements: many }, "whole", undefined, who);
    expect(saved.accepted!.elements).toHaveLength(many.length);
    // an import's merge goes through submit: bounded by the scene's limits too, not the live one
    const merged = await room.submit({ id: "merge", elements: many.map((el) => ({ el: { ...el, x: 5, version: 5 } })) }, { ...who, kind: "import" });
    expect(merged.accepted!.elements).toHaveLength(many.length);
  });

  it("refuses a live update of more than 5,000 elements on the socket (nothing reaches the room)", async () => {
    const { store } = memoryStore();
    const room = new Room("s", store);
    const submit = vi.spyOn(room, "submit");
    const ws = new FakeSocket();
    attachSocket(() => room, ws as any, { id: "u-w", email: "w@example.com", name: "W", avatar: null } as any, "write", 1_000);
    ws.say({ t: "hello", v: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const elements = Array.from({ length: LIMITS.elementsPerBatch + 1 }, (_, i) => ({ el: rect(`e${i}`) }));
    ws.say({ t: "update", batch: { id: "big", elements } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(submit).not.toHaveBeenCalled();
    expect(ws.sent.at(-1)).toMatchObject({ t: "refused", batch: "big", retry: false });
    expect(tooManyElements({ elements: elements.slice(1) })).toBeNull();
  });

  it("refuses a batch whose elements are not a list (instead of failing as a lost answer)", () => {
    expect(() => applyBatch({ seq: 0, elements: new Map(), doc: {} }, { id: "b", elements: {} as any }, opts)).toThrow(BatchRefused);
  });
});

describe("whole saves never erase a drawing by accident", () => {
  it("refuses a scene file without an elements list", () => {
    expect(() => parseSceneJson("{}")).toThrow();
    expect(() => parseSceneJson(JSON.stringify({ elements: null }))).toThrow();
    expect(parseSceneJson(JSON.stringify({ elements: [] })).elements).toEqual([]);
  });

  it("refuses a save with an invalid element and keeps the scene as it was", async () => {
    const { store } = memoryStore([rect("a"), rect("b")]);
    const room = new Room("s", store);
    await expect(room.submitWhole({ elements: [rect("a"), { id: "b" }] }, "w1", undefined, who)).rejects.toBeInstanceOf(BatchRefused);
    const current = await room.current();
    expect(() => batchOfScene(current, { elements: [42] }, "w2")).toThrow(BatchRefused);
    expect([...(await room.current()).elements.values()].filter((el) => !el.isDeleted)).toHaveLength(2);
  });

  it("keeps a numeric base (the stale check), refuses one that is not a version", () => {
    expect(saveBaseOf(12)).toBe("12");
    expect(saveBaseOf("12")).toBe("12");
    expect(saveBaseOf(undefined)).toBeUndefined();
    expect(saveBaseOf(null)).toBeUndefined();
    expect(saveBaseOf(1.5)).toBeNull();
    expect(saveBaseOf({})).toBeNull();
  });
});

describe("index repair within one batch", () => {
  it("gives two elements with the same index different ones", () => {
    const { elements } = applyBatch({ seq: 0, elements: new Map(), doc: {} }, { id: "b", elements: [{ el: rect("x", { index: "a0" }) }, { el: rect("y", { index: "a0" }) }] }, opts);
    const indices = elements.map((el) => el.index);
    expect(new Set(indices).size).toBe(2);
  });

  it("puts an element without an index above the batch's own new ones", () => {
    const state: SceneState = { seq: 0, elements: new Map([["old", rect("old", { index: "a0" })]]), doc: {} };
    const { elements } = applyBatch(state, { id: "b", elements: [{ el: rect("x", { index: "a5" }) }, { el: rect("y") }] }, opts);
    const y = elements.find((el) => el.id === "y")!;
    expect(y.index! > "a5").toBe(true);
  });
});

describe("text Postgres' jsonb can't store", () => {
  it("finds a NUL or a lone surrogate, not an escaped backslash or a paired emoji", () => {
    expect(unstorable(JSON.stringify({ text: "a\u0000b" }))).toBe(true);
    expect(unstorable(JSON.stringify({ text: "half \ud83d" }))).toBe(true);
    expect(unstorable(JSON.stringify({ text: "\udc00" }))).toBe(true);
    expect(unstorable(JSON.stringify({ text: "smile 😀" }))).toBe(false);
    expect(unstorable(JSON.stringify({ text: String.raw`\u0000 typed` }))).toBe(false);
  });

  it("refuses such an element or comment as a refusal (not a lost answer, not retried)", () => {
    const state: SceneState = { seq: 0, elements: new Map(), doc: {} };
    expect(() => applyBatch(state, { id: "b", elements: [{ el: rect("t", { type: "text", text: "x\u0000" }) }] }, opts)).toThrow(BatchRefused);
    expect(() => mergeDoc({}, { appState: { viewBackgroundColor: "\ud800" } })).toThrow(BatchRefused);
  });

  it("maps Postgres' data errors (class 22) as refusals", () => {
    expect(isDataError({ code: "22P05" })).toBe(true);
    expect(isDataError({ code: "40001" })).toBe(false);
    expect(isDataError(new Error("x"))).toBe(false);
  });
});

describe("deleted content and readers", () => {
  const secret = rect("gone", { type: "text", text: "confidential", isDeleted: true, version: 4, versionNonce: 9, index: "a1", updated: 5 });

  it("a joining reader or commenter gets deleted elements as tombstones, an editor whole", async () => {
    const { store } = memoryStore([secret, rect("kept", { index: "a2" })]);
    const room = new Room("s", store);
    const reader = conn("r", "read");
    const commenter = conn("c", "comment");
    const editor = conn("e", "write");
    for (const one of [reader, commenter, editor]) {
      await room.join(one.c, null);
    }
    const initOf = (one: ReturnType<typeof conn>) => one.sent.find((m) => m.t === "init");
    expect(initOf(reader).elements.find((el: El) => el.id === "gone")).toEqual(tombstone(secret));
    expect(JSON.stringify(initOf(commenter))).not.toContain("confidential");
    expect(initOf(editor).elements.find((el: El) => el.id === "gone").text).toBe("confidential");
  });

  it("a deletion reaches readers as a tombstone, editors whole", async () => {
    const { store } = memoryStore([rect("t", { type: "text", text: "secret words", index: "a1" })]);
    const room = new Room("s", store);
    const reader = conn("r", "read");
    const editor = conn("e", "write");
    await room.join(reader.c, null);
    await room.join(editor.c, null);
    await room.submit({ id: "del", elements: [{ el: rect("t", { type: "text", text: "secret words", index: "a1", isDeleted: true }) }] }, who);
    const appliedOf = (one: ReturnType<typeof conn>) => one.sent.find((m) => m.t === "applied");
    expect(JSON.stringify(appliedOf(reader))).not.toContain("secret words");
    expect(appliedOf(reader).elements[0]).toMatchObject({ id: "t", type: "text", isDeleted: true });
    expect(appliedOf(editor).elements[0].text).toBe("secret words");
  });

  it("images: only those a live element shows", () => {
    const state: SceneState = { seq: 1, elements: new Map([["i", rect("i", { type: "image", fileId: "f1" })], ["d", rect("d", { type: "image", fileId: "f2", isDeleted: true })]]), doc: {} };
    expect(usesFile(state, "f1")).toBe(true);
    expect(usesFile(state, "f2")).toBe(false);
  });
});

describe("joining", () => {
  it("asks the store once for all of a reconnect's unanswered batches", async () => {
    const { store, batches } = memoryStore();
    batches.set("b1", 1);
    const room = new Room("s", store);
    const tab = conn("t");
    await room.join(tab.c, null, ["b1", "b2", "b3"]);
    expect(store.landed).toHaveBeenCalledTimes(1);
    expect(store.seqOfBatch).not.toHaveBeenCalled();
    expect(tab.sent[0]).toMatchObject({ t: "init", landed: ["b1"] });
  });

  it("never takes more than the most sockets, even when the last joins come at once", async () => {
    const { store } = memoryStore();
    const room = new Room("s", store);
    for (let i = 0; i < MAX_MEMBER_SOCKETS - 1; i++) {
      await room.join(conn(`m${i}`).c, null);
    }
    const [a, b] = [conn("a"), conn("b")];
    await Promise.all([room.join(a.c, null), room.join(b.c, null)]);
    expect(room.conns.size).toBe(MAX_MEMBER_SOCKETS);
    expect([...a.closed, ...b.closed].map(([code]) => code)).toEqual([4429]);
  });
});

describe("outgoing backpressure", () => {
  it("drops presence when the socket is slow, sends everything else", () => {
    const drain = drainOf(0);
    expect(backpressure({ t: "presence" }, BACKPRESSURE.slowBytes + 1, drain, 0)).toBe("drop");
    expect(backpressure({ t: "presence" }, 10, drain, 0)).toBe("send");
    expect(backpressure({ t: "applied" }, BACKPRESSURE.slowBytes + 1, drain, 0)).toBe("send");
  });

  it("closes a socket whose buffer makes no progress for the window (the tab reconnects and catches up)", () => {
    const drain = drainOf(0);
    const big = 20 * 1024 * 1024;
    expect(backpressure({ t: "applied" }, big, drain, 0)).toBe("send");
    sent(drain, 1_000);
    // nothing went out: the buffer holds all of it and the new message
    expect(backpressure({ t: "applied" }, big + 1_000, drain, BACKPRESSURE.stalledMs)).toBe("send");
    sent(drain, 1_000);
    expect(backpressure({ t: "applied" }, big + 2_000, drain, BACKPRESSURE.stalledMs + 1)).toBe("close");
  });

  it("keeps a socket that drains a big init slowly, however long it takes (found in review: closed after 60 s, reconnect loop)", () => {
    const drain = drainOf(0);
    let buffered = 25 * 1024 * 1024; // the init, far above any fixed level
    sent(drain, buffered);
    for (let t = 10_000; t <= 10 * BACKPRESSURE.stalledMs; t += 10_000) {
      buffered -= 150_000; // ~120 kbit/s: slow, but going out
      expect(backpressure({ t: "applied" }, buffered, drain, t)).toBe("send");
      sent(drain, 2_000);
      buffered += 2_000;
    }
  });

  it("starts the clock again once the buffer is empty", () => {
    const drain = drainOf(0);
    expect(backpressure({ t: "applied" }, 5_000, drain, 0)).toBe("send");
    expect(backpressure({ t: "applied" }, 0, drain, BACKPRESSURE.stalledMs + 1)).toBe("send");
    expect(backpressure({ t: "applied" }, 5_000, drain, 2 * BACKPRESSURE.stalledMs)).toBe("send");
  });
});

describe("an account's sockets closed", () => {
  it("closes the account's tabs in every room, nobody else's", async () => {
    const rooms = new Rooms(() => memoryStore().store);
    const mine1 = conn("m1", "write", "u-me");
    const mine2 = conn("m2", "read", "u-me");
    const theirs = conn("o", "write", "u-other");
    await rooms.get("s1").join(mine1.c, null);
    await rooms.get("s1").join(theirs.c, null);
    await rooms.get("s2").join(mine2.c, null);
    rooms.closeUser("u-me", 4401, "Signed out");
    expect(mine1.closed).toEqual([[4401, "Signed out"]]);
    expect(mine2.closed).toEqual([[4401, "Signed out"]]);
    expect(theirs.closed).toEqual([]);
    expect([...rooms.get("s1").conns.keys()]).toEqual(["o"]);
    expect(theirs.sent.at(-1)).toEqual({ t: "leave", id: "m1" });
    rooms.closeAll();
  });
});

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

describe.skipIf(!BASE)("the room's store in Postgres", () => {
  const dbName = `kurviq_room_g1_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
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

  const user = async () =>
    (await sql<{ id: string }[]>`insert into users (google_sub, email) values (${randomUUID()}, ${`${randomUUID()}@example.test`}) returning id`)[0].id;

  it("finds a reconnect's landed batches in one query", async () => {
    const owner = await user();
    const scene = await createScene(sql, owner, "Landed");
    const store = roomStoreOf(sql, scene.id);
    const accepted = { elements: [rect("a")], doc: {}, changed: { a: ["added"] } };
    await store.commit({ expected: 0, accepted, doc: {}, by: owner, kind: "user", batchId: "one" });
    expect(await landedBatches(sql, scene.id, ["one", "two"])).toEqual(new Set(["one"]));
    expect(await store.landed(["two"])).toEqual(new Set());
  });

  it("refuses an element the database can't store (no lost answer, nothing stored)", async () => {
    const owner = await user();
    const scene = await createScene(sql, owner, "Nul");
    const store = roomStoreOf(sql, scene.id);
    const accepted = { elements: [rect("t", { type: "text", text: "a\u0000b" })], doc: {}, changed: { t: ["added"] } };
    await expect(store.commit({ expected: 0, accepted, doc: {}, by: owner, kind: "user", batchId: "nul" })).rejects.toBeInstanceOf(BatchRefused);
    expect((await sql<{ seq: number }[]>`select seq from scenes where id = ${scene.id}`)[0].seq).toBe(0);
  });

  it("sign out everywhere tells the rooms (their sockets close)", async () => {
    const config = {
      cookieKey: randomBytes(32).toString("base64"),
      cookieKeyPrevious: null,
      driveTokenKey: randomBytes(32).toString("base64"),
      driveTokenKeyPrevious: null,
      googleClientId: "client",
      googleClientSecret: "secret",
      googleApiBase: "http://google.test/fake",
      publicOrigin: "https://kurviq.com",
    } as unknown as Config;
    const userId = await user();
    const token = await createSession(sql, tokenKeysOf(config.driveTokenKey), { userId, kind: "web", origin: null, refreshToken: "r", drive: true });
    const signedOutEverywhere = vi.fn();
    const fetch = vi.fn(async () => new Response("{}"));
    const ctx = { sql, config, fetch: fetch as unknown as typeof globalThis.fetch, signedOutEverywhere };
    const answer = await handleSignIn(new Request("http://server/internal/logout-all", { method: "POST", body: JSON.stringify({ token }) }), ctx);
    expect(answer!.status).toBe(200);
    expect(signedOutEverywhere).toHaveBeenCalledWith(userId);
    expect(await findSession(sql, token, { kind: "web" })).toBeNull();
  });
});
