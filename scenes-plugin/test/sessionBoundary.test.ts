// Code review round 2 (sessions and live admission, online/server/src/store.ts
// userOf, sessions.ts, room/*, live.ts): a sign-in older than the account's
// "sign out everywhere" or its deletion is refused on every request, at a
// tab's join and before its queued change commits; a socket is the account's
// from its upgrade on (closed before its hello too); deleted elements in
// previews reach readers as tombstones; the deletion boundary lives in the
// database (a restart, a new sign-in don't clear it). With KURVIQ_TEST_PG
// (a scratch database) also the store's side.
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
import { EventEmitter } from "node:events";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { connect, migrate } from "../../online/server/src/db";
import { tokenKeysOf } from "../../online/server/src/driveToken";
import { attachSocket } from "../../online/server/src/live";
import { tombstone } from "../../online/server/src/room/core";
import { Room, SignedOut, TICK_MS } from "../../online/server/src/room/room";
import { Rooms, roomStoreOf } from "../../online/server/src/room/rooms";
import { createSession, DELETION_KEPT_MS, endAllSessions, endedSince, pruneSessions } from "../../online/server/src/sessions";
import { handleSignIn } from "../../online/server/src/signIn";
import { createScene, forgetUser, forgetUserCache, userOf } from "../../online/server/src/store";

import type { Config } from "../../online/server/src/config";
import type { Sql } from "../../online/server/src/db";
import type { EdgeUser } from "../../online/server/src/edge";
import type { El, SceneState } from "../../online/server/src/room/core";
import type { Conn, RoomStore } from "../../online/server/src/room/room";
import type { Role } from "../../online/server/src/store";

const rect = (id: string, extra: Partial<El> = {}): El => ({ id, type: "rectangle", x: 0, y: 0, width: 10, height: 10, version: 1, versionNonce: 1, index: "a1", ...extra });

const memoryStore = (access?: RoomStore["access"]) => {
  const state: SceneState = { seq: 0, elements: new Map(), doc: {} };
  const batches = new Map<string, number>();
  const store: RoomStore = {
    load: async () => ({ seq: state.seq, elements: new Map(state.elements), doc: state.doc }),
    commit: vi.fn(async ({ batchId }) => {
      state.seq += 1;
      batches.set(batchId, state.seq);
      return state.seq;
    }),
    seqOfBatch: async (batchId) => batches.get(batchId) ?? null,
    landed: async (ids) => new Set(ids.filter((id) => batches.has(id))),
    changedSince: async () => [],
    ...(access ? { access } : {}),
  };
  return store;
};

const conn = (id: string, role: Role = "write", extra: Partial<Conn> = {}) => {
  const sent: any[] = [];
  const closed: Array<[number, string]> = [];
  const c: Conn = {
    id,
    person: { id, userId: `u-${id}`, name: id, avatar: null, color: "#000", role },
    email: `${id}@example.com`,
    send: (message) => sent.push(structuredClone(message)),
    close: (code, reason) => closed.push([code, reason]),
    isOpen: () => closed.length === 0,
    ...extra,
  };
  return { c, sent, closed };
};

/** a WebSocket as the ws package has it, enough for attachSocket */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: any[] = [];
  readonly closed: Array<[number, string]> = [];
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close(code: number, reason: string) {
    this.closed.push([code, reason]);
    this.readyState = 3;
    this.emit("close");
  }
  terminate() {
    this.close(1006, "");
  }
  say(message: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("previews and readers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a deleted element in an editor's preview reaches readers and commenters as a tombstone, editors whole (found in review)", async () => {
    const room = new Room("s", memoryStore());
    const editor = conn("e");
    const other = conn("o");
    const reader = conn("r", "read");
    const commenter = conn("c", "comment");
    for (const one of [editor, other, reader, commenter]) {
      await room.join(one.c, null);
    }
    const erased = rect("t", { type: "text", text: "secret words", isDeleted: true, version: 3 });
    room.presence("e", "preview", [erased, rect("live", { text: "visible" })]);
    vi.advanceTimersByTime(TICK_MS + 1);
    const previewOf = (one: ReturnType<typeof conn>) => one.sent.find((m) => m.t === "presence")?.updates[0].preview;
    expect(JSON.stringify(previewOf(reader))).not.toContain("secret words");
    expect(previewOf(reader)).toEqual([tombstone(erased), rect("live", { text: "visible" })]);
    expect(JSON.stringify(previewOf(commenter))).not.toContain("secret words");
    expect(previewOf(other)[0].text).toBe("secret words");
  });
});

describe("a sign-in that ended (sign out everywhere)", () => {
  it("a socket is the account's from its upgrade: closed before its hello too", () => {
    const rooms = new Rooms(() => memoryStore());
    const ws = new FakeSocket();
    const other = new FakeSocket();
    const user = { id: "u-me", email: "me@example.com", name: "Me", avatar: null } as any;
    attachSocket(() => rooms.get("s"), ws as any, user, "write", 1_000, { signedInAt: 1, track: (c) => rooms.track(c) });
    attachSocket(() => rooms.get("s"), other as any, { ...user, id: "u-other" }, "write", 1_000, { signedInAt: 1, track: (c) => rooms.track(c) });
    rooms.closeUser("u-me", 4401, "Signed out");
    expect(ws.closed).toEqual([[4401, "Signed out"]]);
    expect(other.closed).toEqual([]);
    // closed sockets are forgotten
    rooms.closeUser("u-me", 4401, "Signed out");
    expect(ws.closed).toHaveLength(1);
    rooms.closeAll();
  });

  it("a joining tab whose sign-in ended is closed with 4401, never let in", async () => {
    const access = vi.fn(async (_userId: string, signedInAt?: number) => ({ role: "write" as Role, trashed: false, signedOut: (signedInAt ?? 0) < 100 }));
    const room = new Room("s", memoryStore(access));
    const stale = conn("old", "write", { signedInAt: 50 });
    const fresh = conn("new", "write", { signedInAt: 150 });
    await room.join(stale.c, null);
    await room.join(fresh.c, null);
    expect(stale.closed).toEqual([[4401, "Signed out"]]);
    expect(stale.sent.find((m) => m.t === "init")).toBeUndefined();
    expect([...room.conns.keys()]).toEqual(["new"]);
    expect(access).toHaveBeenCalledWith("u-old", 50, undefined); // no session id: the account's boundary only
  });

  it("a change queued before the sign-out is not stored: refused to be sent again, the socket closes with 4401", async () => {
    let signedOutAt = Infinity;
    const store = memoryStore(async (_userId, signedInAt) => ({ role: "write", trashed: false, signedOut: (signedInAt ?? 0) < signedOutAt }));
    const room = new Room("s", store);
    const ws = new FakeSocket();
    attachSocket(() => room, ws as any, { id: "u-me", email: "me@example.com", name: "Me", avatar: null } as any, "write", 1_000, { signedInAt: 10 });
    signedOutAt = 0;
    ws.say({ t: "hello", v: 1 });
    await settle();
    expect(ws.sent.find((m) => m.t === "init")).toBeTruthy();
    signedOutAt = 20; // signed out everywhere after the tab's sign-in (10)
    ws.say({ t: "update", batch: { id: "late", elements: [{ el: rect("a") }] } });
    await settle();
    expect(store.commit).not.toHaveBeenCalled();
    expect(ws.sent.at(-1)).toMatchObject({ t: "refused", batch: "late", retry: true });
    expect(ws.closed).toEqual([[4401, "Signed out"]]);
    await expect(room.submit({ id: "x", elements: [{ el: rect("b") }] }, { by: "u-me", role: "write", email: null, signedInAt: 10 })).rejects.toBeInstanceOf(SignedOut);
  });
});

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

describe.skipIf(!BASE)("session boundaries in Postgres", () => {
  const dbName = `kurviq_s1_boundary_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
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

  beforeEach(() => forgetUserCache());

  const person = (): EdgeUser => ({ sub: `sub-${randomUUID()}`, email: `${randomUUID()}@example.test`, name: "P", avatar: null, verified: true });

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

  it("a sign-in older than 'sign out everywhere' is refused on every request, cached or not; a newer one isn't (found in review: the Worker's 10 s cache)", async () => {
    const me = person();
    const before = Date.now() - 1_000;
    const row = await userOf(sql, { ...me, signedInAt: before });
    const token = await createSession(sql, tokenKeysOf(config.driveTokenKey), { userId: row.id, kind: "web", origin: null, refreshToken: "r", drive: true });
    const fetch = vi.fn(async () => new Response("{}"));
    const answer = await handleSignIn(new Request("http://server/internal/logout-all", { method: "POST", body: JSON.stringify({ token }) }), {
      sql,
      config,
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    expect(answer!.status).toBe(200);
    // the in-process cache was told; the database has it after a restart too
    await expect(userOf(sql, { ...me, signedInAt: before })).rejects.toMatchObject({ status: 401, extra: { notConnected: true } });
    forgetUserCache();
    await expect(userOf(sql, { ...me, signedInAt: before })).rejects.toMatchObject({ status: 401 });
    await expect(userOf(sql, me)).rejects.toMatchObject({ status: 401 }); // no sign-in time: counts as old
    const after = await userOf(sql, { ...me, signedInAt: Date.now() + 1 });
    expect(after.id).toBe(row.id);
    // the cache holds the boundary: an old sign-in is still refused next to a new one
    await expect(userOf(sql, { ...me, signedInAt: before })).rejects.toMatchObject({ status: 401 });
    // a genuine Google sign-in is never refused
    expect((await userOf(sql, me, { signIn: true })).id).toBe(row.id);
  });

  it("the room's access check: a sign-in that ended since (or an account gone) is signed out", async () => {
    const me = person();
    const row = await userOf(sql, me);
    const scene = await createScene(sql, row.id, "Mine");
    const store = roomStoreOf(sql, scene.id);
    const signedIn = Date.now() - 1_000;
    expect(await store.access!(row.id, signedIn)).toEqual({ role: "owner", entry: "owner", trashed: false });
    await endAllSessions(sql, row.id);
    expect(await store.access!(row.id, signedIn)).toMatchObject({ role: null, signedOut: true });
    expect(await store.access!(row.id, Date.now() + 1)).toEqual({ role: "owner", entry: "owner", trashed: false });
    expect(await store.access!(row.id)).toEqual({ role: "owner", entry: "owner", trashed: false }); // no sign-in to check (a whole save)
    expect(await endedSince(sql, randomUUID(), Date.now())).toBe(true);
  });

  it("the deletion boundary lives in the database: a restart or a new sign-in don't let an older sign-in make the account again (found in review)", async () => {
    const me = person();
    const before = Date.now() - 1_000;
    const row = await userOf(sql, { ...me, signedInAt: before });
    await sql`delete from users where id = ${row.id}`;
    forgetUser(me.sub);
    forgetUserCache(); // a restart
    await expect(userOf(sql, { ...me, signedInAt: before })).rejects.toMatchObject({ status: 401, extra: { accountDeleted: true } });
    expect(await sql`select 1 from users where google_sub = ${me.sub}`).toHaveLength(0);
    // a genuine sign-in makes it again; an old sign-in still can't use it
    const again = await userOf(sql, me, { signIn: true });
    expect(again.id).not.toBe(row.id);
    await expect(userOf(sql, { ...me, signedInAt: before })).rejects.toMatchObject({ status: 401 });
    forgetUserCache();
    await expect(userOf(sql, { ...me, signedInAt: before })).rejects.toMatchObject({ status: 401 });
    expect((await userOf(sql, { ...me, signedInAt: Date.now() + 1 })).id).toBe(again.id);
  });

  it("deletions are kept a day (retention)", async () => {
    const sub = `sub-${randomUUID()}`;
    await sql`insert into account_deletions (google_sub, deleted_at) values (${sub}, ${new Date(Date.now() - DELETION_KEPT_MS - 1_000)})`;
    const recent = `sub-${randomUUID()}`;
    await sql`insert into account_deletions (google_sub, deleted_at) values (${recent}, now())`;
    await pruneSessions(sql);
    const left = await sql<{ google_sub: string }[]>`select google_sub from account_deletions where google_sub in (${sub}, ${recent})`;
    expect(left.map((one) => one.google_sub)).toEqual([recent]);
  });
});
