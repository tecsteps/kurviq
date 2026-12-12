// Code review round 3 (T1: sessions, identity, account deletion):
// - a cold account lookup racing a deletion (or "sign out everywhere") never
//   makes the account again nor caches a stale boundary (online/server/src/store.ts
//   userOf: one transaction under the account's lock; a forgetUser meanwhile
//   keeps its answer out of the cache);
// - stillSignedIn reads the boundary again, uncached (for requests that waited);
// - a session's id (`sid`, the hex SHA-256 of its token) travels in the signed
//   edge identity (the Worker, SERVER_STATE on); the sockets opened with it close
//   when that session ends (POST /auth/logout at once, an hourly sweep for the rest);
// - the agent pairing's socket is refused when the tab expects another account
//   than its session's (`expect`), and signed out needs the tab's explicit word;
// - an account's deletion queues the cleanup outside the database (the grant at
//   Google, its public snapshots) as a job in its own transaction, retried until done.
// With KURVIQ_TEST_PG (a scratch database) also the Postgres side.
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
import { EventEmitter } from "node:events";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { accountCleanupJob, deleteAccount } from "../../online/server/src/account";
import { ACCOUNT_CLEANUP_JOB, CLEANUP_DELAY_S } from "../../online/server/src/accountStore";
import { PairingHub } from "../../online/server/src/agents/pairing";
import { agentUpgrade, agreedAccount, EXPECT_SIGNED_OUT } from "../../online/server/src/agents/routes";
import { connect, migrate } from "../../online/server/src/db";
import { tokenKeysOf } from "../../online/server/src/driveToken";
import { signEdge, verifyEdge } from "../../online/server/src/edge";
import { registerJob, runOneJob } from "../../online/server/src/jobs";
import { attachSocket } from "../../online/server/src/live";
import { PublicSnapshots, publicKey } from "../../online/server/src/publicSnapshot";
import { memoryBlobs } from "../../online/server/src/r2";
import { SignedOut } from "../../online/server/src/room/room";
import { Rooms, roomStoreOf } from "../../online/server/src/room/rooms";
import { createSession, endAllSessions, endedSessions, endedSince, hashSessionToken, newSessionToken, sidOf, sweepEndedSessions } from "../../online/server/src/sessions";
import { health } from "../../online/server/src/health";
import { handleSignIn, revokeSealedGrant } from "../../online/server/src/signIn";
import { forgetUser, forgetUserCache, lockAccountById, stillSignedIn, userOf } from "../../online/server/src/store";
import { handleCloud } from "../../online/worker/cloud";
import { forgetServerSessions, sidOfSession } from "../../online/worker/serverSession";

import type { Config } from "../../online/server/src/config";
import type { Sql } from "../../online/server/src/db";
import type { EdgeUser } from "../../online/server/src/edge";
import type { StateCtx } from "../../online/server/src/serverState";

const ORIGIN = "https://kurviq.com";

/** a WebSocket as the ws package has it, enough for attachSocket and the pairing hub */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  readonly closed: Array<[number | undefined, string | undefined]> = [];
  send() {}
  close(code?: number, reason?: string) {
    this.closed.push([code, reason]);
    this.readyState = 3;
    this.emit("close");
  }
  terminate() {
    this.close(1006, "");
  }
}

const hex = (char: string) => char.repeat(64);

describe("the sockets of a session that ended", () => {
  it("scene sockets: those opened with the session close, others stay; the sids in use are known", () => {
    const rooms = new Rooms(() => roomStoreOf(null as unknown as Sql, "s"));
    const user = { id: "u-me", email: "me@example.com", name: "Me", avatar: null } as any;
    const mine = new FakeSocket();
    const otherDevice = new FakeSocket();
    const older = new FakeSocket(); // a Worker that sent no sid: no session to end it by
    attachSocket(() => rooms.get("s"), mine as any, user, "write", 1_000, { signedInAt: 1, track: (c) => rooms.track(c, hex("a")) });
    attachSocket(() => rooms.get("s"), otherDevice as any, user, "write", 1_000, { signedInAt: 1, track: (c) => rooms.track(c, hex("b")) });
    attachSocket(() => rooms.get("s"), older as any, user, "write", 1_000, { signedInAt: 1, track: (c) => rooms.track(c) });
    expect([...rooms.sessionIds()].sort((x, y) => x.localeCompare(y))).toEqual([hex("a"), hex("b")]);
    rooms.closeSession(hex("a"), 4401, "Signed out");
    expect(mine.closed).toEqual([[4401, "Signed out"]]);
    expect(otherDevice.closed).toEqual([]);
    expect(older.closed).toEqual([]);
    expect([...rooms.sessionIds()]).toEqual([hex("b")]);
    rooms.closeAll();
  });

  it("agent tab sockets: by session, or all of an account (signed out everywhere)", () => {
    const hub = new PairingHub({ build: "b", appUrl: ORIGIN });
    const a1 = new FakeSocket();
    const a2 = new FakeSocket();
    const b = new FakeSocket();
    const out = new FakeSocket();
    for (const [ws, account, sid] of [[a1, "A", hex("1")], [a2, "A", hex("2")], [b, "B", hex("3")], [out, null, undefined]] as const) {
      const handle = hub.attach("p", ws, `t-${String(sid)}`, account, sid);
      ws.on("close", () => handle.close());
    }
    expect([...hub.sessionIds()].sort((x, y) => x.localeCompare(y))).toEqual([hex("1"), hex("2"), hex("3")]);
    hub.closeTabs({ sid: hex("1") });
    expect(a1.closed).toEqual([[4401, "Signed out"]]);
    expect(a2.closed).toEqual([]);
    hub.closeTabs({ account: "A" });
    expect(a2.closed).toEqual([[4401, "Signed out"]]);
    expect(b.closed).toEqual([]);
    expect(out.closed).toEqual([]);
    expect([...hub.sessionIds()]).toEqual([hex("3")]);
  });

  it("the edge identity carries a well-formed sid only", async () => {
    const user: EdgeUser = { sub: "s1", email: "a@b.c", name: null, avatar: null, verified: true, signedInAt: 5, sid: hex("c") };
    const header = (headers: Record<string, string>) => (name: string) => headers[name];
    const good = await signEdge("k", { method: "GET", path: "/x", user, ip: "" });
    expect((await verifyEdge("k", { method: "GET", path: "/x", header: header(good) }))?.user).toEqual(user);
    const bad = await signEdge("k", { method: "GET", path: "/x", user: { ...user, sid: "not-a-sid" }, ip: "" });
    expect((await verifyEdge("k", { method: "GET", path: "/x", header: header(bad) }))?.user?.sid).toBeUndefined();
  });
});

describe("the agent pairing: the account the tab expects", () => {
  const signedIn = { account: "uuid-a", sid: hex("a"), sub: "sub-a", email: "A@example.com" };

  it("agrees by Google id or address; disagrees otherwise; signed out only when the tab says so", () => {
    expect(agreedAccount(signedIn, "sub-a")).toEqual({ ok: true, account: "uuid-a" });
    expect(agreedAccount(signedIn, "a@example.com")).toEqual({ ok: true, account: "uuid-a" });
    expect(agreedAccount(signedIn, "sub-b")).toEqual({ ok: false });
    expect(agreedAccount(signedIn, EXPECT_SIGNED_OUT)).toEqual({ ok: false });
    // the session expired or was revoked elsewhere, the tab still thinks it is signed in
    expect(agreedAccount({ account: null }, "sub-a")).toEqual({ ok: false });
    expect(agreedAccount({ account: null }, EXPECT_SIGNED_OUT)).toEqual({ ok: true, account: null });
    expect(agreedAccount({ account: undefined }, EXPECT_SIGNED_OUT)).toEqual({ ok: false });
    // an older app names nothing: its account stays, but signed out it reaches no agent
    expect(agreedAccount(signedIn, null)).toEqual({ ok: true, account: "uuid-a" });
    expect(agreedAccount({ account: null }, null)).toEqual({ ok: true, account: undefined });
  });

  it("refuses the socket with 409 when the session disagrees (found in review: a signed-out grant reached an account's canvas)", async () => {
    const noSession = (async () => []) as unknown as Sql;
    const ctx = { sql: noSession, config: { publicOrigin: ORIGIN } as unknown as Config } as StateCtx;
    const written: string[] = [];
    const socket = { write: (text: string) => written.push(text), destroy: () => {}, once: () => {} };
    const req = { url: `/live/${"k".repeat(32)}?tab=t1&expect=sub-a`, headers: { origin: ORIGIN, cookie: `__Host-kq=${newSessionToken()}` } };
    expect(await agentUpgrade(ctx, req as any, socket as any, Buffer.alloc(0), async () => ({ user: null, ip: "1.2.3.4" }))).toBe(true);
    expect(written.join("")).toMatch(/^HTTP\/1\.1 409 /);
  });
});

describe("the Worker signs the session's id into the identity (SERVER_STATE on)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    forgetServerSessions();
  });

  it("the sid is the hex SHA-256 of the session token: the new one after a takeover, none for a sealed one", async () => {
    const token = newSessionToken();
    expect(await sidOfSession(token, undefined)).toBe(sidOf(hashSessionToken(token)));
    const renewed = newSessionToken();
    expect(await sidOfSession(null, renewed)).toBe(sidOf(hashSessionToken(renewed)));
    expect(await sidOfSession("v1.sealed.session.from.before", undefined)).toBeUndefined();
    expect(await sidOfSession(null, undefined)).toBeUndefined();
  });

  it("a forwarded request carries signedInAt and sid, never the token", async () => {
    const env = { SERVER_STATE: "on", CLOUD_SCENES: "on", CLOUD_ORIGIN: "https://origin.example", EDGE_SECRET: "edge-secret", COOKIE_KEY: Buffer.alloc(32, 3).toString("base64") } as any;
    const token = newSessionToken();
    const session = { a: "access", ae: Date.now() + 3_600_000, user: { email: "a@b.c", name: null, avatarUrl: null, verified: true }, drive: true, sub: "sub-1", iat: 1234 };
    const forwarded: Headers[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init: RequestInit) => {
        if (new URL(input).pathname === "/internal/session") {
          return new Response(JSON.stringify({ session }), { headers: { "Content-Type": "application/json" } });
        }
        forwarded.push(new Headers(init.headers));
        return new Response("{}", { headers: { "Content-Type": "application/json" } });
      }),
    );
    const url = new URL(`${ORIGIN}/api/account`);
    const res = await handleCloud(new Request(url, { headers: { Cookie: `__Host-kq=${token}` } }), env, url);
    expect(res?.status).toBe(200);
    const sent = forwarded.at(-1)!;
    const id = await verifyEdge("edge-secret", { method: "GET", path: "/api/account", header: (name) => sent.get(name) ?? undefined });
    expect(id?.user).toMatchObject({ sub: "sub-1", signedInAt: 1234, sid: sidOf(hashSessionToken(token)) });
    expect(JSON.stringify([...sent])).not.toContain(token);
  });
});

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

describe.skipIf(!BASE)("sessions and deletion in Postgres", () => {
  const dbName = `kurviq_t1_r3_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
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

  beforeEach(() => forgetUserCache());

  const person = (): EdgeUser => ({ sub: `sub-${randomUUID()}`, email: `${randomUUID()}@example.test`, name: "P", avatar: null, verified: true });
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const config = {
    cookieKey: randomBytes(32).toString("base64"),
    cookieKeyPrevious: null,
    driveTokenKey: randomBytes(32).toString("base64"),
    driveTokenKeyPrevious: null,
    googleClientId: "client",
    googleClientSecret: "secret",
    googleApiBase: "http://google.test/fake",
    publicOrigin: ORIGIN,
  } as unknown as Config;
  const keys = () => tokenKeysOf(config.driveTokenKey);

  it("a cold lookup that started while the deletion was uncommitted doesn't make the account again (found in review)", async () => {
    const me = person();
    const before = Date.now() - 1_000;
    const row = await userOf(sql, { ...me, signedInAt: before });
    forgetUserCache();
    let commit!: () => void;
    const committed = new Promise<void>((resolve) => (commit = resolve));
    let begun!: () => void;
    const deleting = new Promise<void>((resolve) => (begun = resolve));
    // the deletion's transaction as accountStore.ts has it: the account's lock, its row gone, not committed yet
    const deletion = sql.begin(async (tx) => {
      await lockAccountById(tx as unknown as Sql, row.id);
      await tx`delete from users where id = ${row.id}`;
      begun();
      await committed;
    });
    await deleting;
    const lookup = userOf(sql, { ...me, signedInAt: before }).then(
      () => "made",
      (error) => error.status,
    );
    await pause(150); // the lookup is under way
    commit();
    await deletion;
    forgetUser(me.sub);
    expect(await lookup).toBe(401);
    expect(await sql`select 1 from users where google_sub = ${me.sub}`).toHaveLength(0);
  });

  it("a lookup under way when the account is forgotten doesn't put its stale boundary into the cache (found in review)", async () => {
    const me = person();
    const before = Date.now() - 1_000;
    await userOf(sql, { ...me, signedInAt: before });
    forgetUserCache();
    const lookup = userOf(sql, { ...me, signedInAt: before, name: "renamed" });
    forgetUser(me.sub); // "sign out everywhere" committed while it ran
    await lookup;
    await sql`update users set signed_out_at = now() where google_sub = ${me.sub}`;
    // read from the database again, not from the lookup's answer
    await expect(userOf(sql, { ...me, signedInAt: before, name: "renamed" })).rejects.toMatchObject({ status: 401 });
  });

  it("a sign out everywhere waits for a lookup under way, and the next one reads it", async () => {
    const me = person();
    const before = Date.now() - 1_000;
    const row = await userOf(sql, { ...me, signedInAt: before });
    forgetUserCache();
    const [ended] = await Promise.all([endAllSessions(sql, row.id), userOf(sql, { ...me, signedInAt: before }).catch(() => null)]);
    expect(ended).toBe(0);
    forgetUser(me.sub);
    await expect(userOf(sql, { ...me, signedInAt: before })).rejects.toMatchObject({ status: 401 });
  });

  it("stillSignedIn reads the boundary now, never the cache", async () => {
    const me = person();
    const before = Date.now() - 1_000;
    const row = await userOf(sql, { ...me, signedInAt: before });
    expect(await stillSignedIn(sql, { user: { ...me, signedInAt: before } })).toBe(true);
    expect(await stillSignedIn(sql, { user: null })).toBe(true);
    await sql`update users set signed_out_at = now() where id = ${row.id}`; // the cache still has the old boundary
    expect(await stillSignedIn(sql, { user: { ...me, signedInAt: before } })).toBe(false);
    expect(await stillSignedIn(sql, { user: { ...me, signedInAt: Date.now() + 1_000 } })).toBe(true);
    await sql`delete from users where id = ${row.id}`;
    expect(await stillSignedIn(sql, { user: { ...me, signedInAt: Date.now() + 1_000 } })).toBe(false);
  });

  it("the sessions that ended: signed out, run out, never there; open ones stay", async () => {
    const row = await userOf(sql, person());
    const open = await createSession(sql, keys(), { userId: row.id, kind: "web", origin: null, refreshToken: "r", drive: true });
    const old = await createSession(sql, keys(), { userId: row.id, kind: "web", origin: null, refreshToken: "r", drive: true, now: Date.now() - 500 * 86_400_000 });
    const sid = (token: string) => sidOf(hashSessionToken(token));
    const gone = hex("f");
    expect(await endedSessions(sql, [sid(open), sid(old), gone, "junk"])).toEqual([sid(old), gone]);
    const closed: string[] = [];
    expect(await sweepEndedSessions(sql, [sid(open), gone], (one) => closed.push(one))).toBe(1);
    expect(closed).toEqual([gone]);
    expect(await endedSessions(sql, [])).toEqual([]);
  });

  it("POST /auth/logout ends this browser's session and closes its sockets at once", async () => {
    const row = await userOf(sql, person());
    const token = await createSession(sql, keys(), { userId: row.id, kind: "web", origin: null, refreshToken: "r", drive: true });
    const ended: string[] = [];
    const ctx: StateCtx = { sql, config, sessionEnded: (sid) => ended.push(sid) };
    const res = await handleSignIn(new Request(`${ORIGIN}/auth/logout`, { method: "POST", headers: { Origin: ORIGIN, Cookie: `__Host-kq=${token}` } }), ctx);
    expect(res!.status).toBe(200);
    expect(ended).toEqual([sidOf(hashSessionToken(token))]);
    expect(await endedSessions(sql, ended)).toEqual(ended);
  });

  it("single-device logout while a socket's upgrade waited: the tab is refused as it joins, its queued changes and admitted requests too (A3#6)", async () => {
    const me = person();
    const row = await userOf(sql, me);
    const token = await createSession(sql, keys(), { userId: row.id, kind: "web", origin: null, refreshToken: "r", drive: true });
    const other = await createSession(sql, keys(), { userId: row.id, kind: "web", origin: null, refreshToken: "r", drive: true });
    const sid = sidOf(hashSessionToken(token));
    const [scene] = await sql<{ id: string }[]>`insert into scenes (owner_id, name, name_key) values (${row.id}, 'Mine', 'mine') returning id`;
    const signedInAt = Date.now() - 1_000;
    const rooms = new Rooms((id) => roomStoreOf(sql, id));
    const room = rooms.get(scene.id);
    expect(await stillSignedIn(sql, { user: { ...me, signedInAt, sid } })).toBe(true);
    // the upgrade checked the session, then waited; meanwhile the logout deleted it and closed the sockets it knew (none yet)
    await sql`delete from sessions where id_hash = ${hashSessionToken(token)}`;
    rooms.closeSession(sid, 4401, "Signed out");
    const ws = new FakeSocket();
    attachSocket(() => room, ws as any, row, "owner", 1_000, { signedInAt, sid, track: (conn) => rooms.track(conn, sid) });
    ws.emit("message", Buffer.from(JSON.stringify({ t: "hello", v: 1 })), false);
    await pause(200);
    expect(ws.closed.map(([code]) => code)).toEqual([4401]);
    expect(room.conns.size).toBe(0);
    // another device's socket of the same account joins
    const otherWs = new FakeSocket();
    attachSocket(() => room, otherWs as any, row, "owner", 1_000, { signedInAt, sid: sidOf(hashSessionToken(other)) });
    otherWs.emit("message", Buffer.from(JSON.stringify({ t: "hello", v: 1 })), false);
    await pause(200);
    expect(otherWs.closed).toEqual([]);
    expect(room.conns.size).toBe(1);
    // a change queued with the ended session is not stored; an admitted request of it is refused
    const change = { id: "b-a36", elements: [{ el: { id: "r1", type: "rectangle", version: 1, versionNonce: 1, x: 0, y: 0, index: "a0" } }] };
    await expect(room.submit(change, { by: row.id, role: "owner", email: row.email, signedInAt, sid })).rejects.toBeInstanceOf(SignedOut);
    expect(await stillSignedIn(sql, { user: { ...me, signedInAt, sid } })).toBe(false);
    expect(await endedSince(sql, row.id, signedInAt, sid)).toBe(true);
    expect(await endedSince(sql, row.id, signedInAt, sidOf(hashSessionToken(other)))).toBe(false);
    expect(await endedSince(sql, row.id, signedInAt)).toBe(false); // without a sid: the account's boundary only
    rooms.closeAll();
  });

  /** the cleanup jobs of these steps (../../online/server/src/accountStore.ts cleanupSteps) */
  const cleanupJobs = (keys: string[]) => sql<{ key: string; payload: any; run_after: Date; attempts: number; last_error: string | null }[]>`
    select key, payload, run_after, attempts, last_error from jobs where kind = ${ACCOUNT_CLEANUP_JOB} and key = any(${sql.array(keys)}) order by key`;
  const noCleanupJobs = () => sql`delete from jobs where kind = ${ACCOUNT_CLEANUP_JOB}`;
  const runAllDue = async (blobs: ReturnType<typeof memoryBlobs>) => {
    await sql`update jobs set run_after = now() where kind = ${ACCOUNT_CLEANUP_JOB}`;
    while (await runOneJob({ sql, blobs })) {
      // every due job once (a failed one waits again)
    }
  };

  it("an account's deletion queues its cleanup in the same transaction, one job per step; the job revokes the grant (sealed until then) and removes the snapshot, again until done", async () => {
    const me = person();
    const row = await userOf(sql, me);
    const token = await createSession(sql, keys(), { userId: row.id, kind: "web", origin: null, refreshToken: "1//refresh-plain", drive: true });
    const [scene] = await sql<{ id: string }[]>`insert into scenes (owner_id, name, name_key, link_access, public_seq) values (${row.id}, 'Pub', 'pub', 'read', 1) returning id`;
    const blobs = memoryBlobs();
    await blobs.put(publicKey(scene.id), Buffer.from("{}"), "application/json");
    // the request's own attempt fails (Google away, R2 away): the jobs still have it
    const failing = { ...blobs, remove: async () => Promise.reject(new Error("R2 is away")) };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const ctx = { sql, rooms: new Rooms((id) => roomStoreOf(sql, id)), blobs: failing, googleApiBase: "", revokeGrant: async () => async () => false };
    const result = await deleteAccount(ctx as any, row);
    expect(result.cleanupFailed).toEqual(["removing a public snapshot"]);
    const grantKey = `${ACCOUNT_CLEANUP_JOB}:grant:${sidOf(hashSessionToken(token))}`;
    const snapshotKey = `${ACCOUNT_CLEANUP_JOB}:snapshot:${scene.id}`;
    const jobs = await cleanupJobs([grantKey, snapshotKey]);
    expect(jobs.map((job) => job.key)).toEqual([grantKey, snapshotKey].sort((a, b) => a.localeCompare(b)));
    expect(jobs.find((job) => job.key === snapshotKey)!.payload).toEqual({ grants: [], snapshots: [scene.id] });
    expect(jobs.find((job) => job.key === grantKey)!.payload.grants).toHaveLength(1);
    expect(JSON.stringify(jobs)).not.toContain("1//refresh-plain"); // sealed, as in the sessions table
    expect(jobs[0].run_after.getTime()).toBeGreaterThan(Date.now() + (CLEANUP_DELAY_S - 60) * 1_000);
    // the jobs container runs them: Google refuses first (tried again later), then takes it
    let google = 503;
    const revoked: string[] = [];
    const fetch = (async (_url: string, init: RequestInit) => {
      revoked.push(new URLSearchParams(String(init.body)).get("token") ?? "");
      return new Response("{}", { status: google });
    }) as unknown as typeof globalThis.fetch;
    registerJob(ACCOUNT_CLEANUP_JOB, accountCleanupJob((grant) => revokeSealedGrant({ sql, config, fetch }, grant)));
    await runAllDue(blobs);
    expect(await blobs.has(publicKey(scene.id))).toBe(false);
    expect((await cleanupJobs([grantKey, snapshotKey])).map((job) => [job.key, job.attempts])).toEqual([[grantKey, 1]]); // the snapshot's step is done
    google = 200;
    await runAllDue(blobs);
    errors.mockRestore();
    expect(revoked.at(-1)).toBe("1//refresh-plain");
    expect(await cleanupJobs([grantKey, snapshotKey])).toHaveLength(0);
  }, 20_000);

  it("a snapshot removal that keeps failing doesn't hold up the grant's revocation or the other snapshots (A3#8)", async () => {
    await noCleanupJobs();
    const row = await userOf(sql, person());
    const token = await createSession(sql, keys(), { userId: row.id, kind: "web", origin: null, refreshToken: "1//r-a38", drive: true });
    const scenes = await sql<{ id: string }[]>`
      insert into scenes (owner_id, name, name_key, link_access) values (${row.id}, 'A', 'a', 'read'), (${row.id}, 'B', 'b', 'read') returning id`;
    const ctx = { sql, rooms: new Rooms((id) => roomStoreOf(sql, id)), blobs: memoryBlobs(), googleApiBase: "" };
    await deleteAccount(ctx as any, row);
    const blobs = memoryBlobs();
    for (const scene of scenes) {
      await blobs.put(publicKey(scene.id), Buffer.from("{}"), "application/json");
    }
    const stuck = publicKey(scenes[0].id);
    const r2 = { ...blobs, remove: async (key: string) => (key === stuck ? Promise.reject(new Error("R2 refuses this one")) : blobs.remove(key)) };
    const revoked: string[] = [];
    const fetch = (async (_url: string, init: RequestInit) => {
      revoked.push(new URLSearchParams(String(init.body)).get("token") ?? "");
      return new Response("{}", { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    registerJob(ACCOUNT_CLEANUP_JOB, accountCleanupJob((grant) => revokeSealedGrant({ sql, config, fetch }, grant)));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await runAllDue(r2 as any);
    await runAllDue(r2 as any);
    errors.mockRestore();
    expect(revoked).toEqual(["1//r-a38"]);
    expect(await blobs.has(publicKey(scenes[1].id))).toBe(false);
    expect(await blobs.has(stuck)).toBe(true);
    const left = await cleanupJobs([`${ACCOUNT_CLEANUP_JOB}:snapshot:${scenes[0].id}`, `${ACCOUNT_CLEANUP_JOB}:snapshot:${scenes[1].id}`, `${ACCOUNT_CLEANUP_JOB}:grant:${sidOf(hashSessionToken(token))}`]);
    expect(left.map((job) => [job.key, job.attempts])).toEqual([[`${ACCOUNT_CLEANUP_JOB}:snapshot:${scenes[0].id}`, 2]]);
  }, 20_000);

  it("missing sign-in settings or a token that doesn't open: the step stays queued, and /api/health says so once it keeps failing (A3#8)", async () => {
    await noCleanupJobs();
    const row = await userOf(sql, person());
    const token = await createSession(sql, keys(), { userId: row.id, kind: "web", origin: null, refreshToken: "1//r-setup", drive: true });
    const ctx = { sql, rooms: new Rooms((id) => roomStoreOf(sql, id)), blobs: memoryBlobs(), googleApiBase: "" };
    await deleteAccount(ctx as any, row);
    const key = `${ACCOUNT_CLEANUP_JOB}:grant:${sidOf(hashSessionToken(token))}`;
    const unconfigured = { ...config, googleClientSecret: "" } as Config;
    const rotated = { ...config, driveTokenKey: randomBytes(32).toString("base64") } as Config;
    const fetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof globalThis.fetch;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const blobs = memoryBlobs();
    registerJob(ACCOUNT_CLEANUP_JOB, accountCleanupJob((grant) => revokeSealedGrant({ sql, config: unconfigured, fetch }, grant)));
    await runAllDue(blobs);
    registerJob(ACCOUNT_CLEANUP_JOB, accountCleanupJob((grant) => revokeSealedGrant({ sql, config: rotated, fetch }, grant)));
    await runAllDue(blobs);
    let [job] = await cleanupJobs([key]);
    expect(job.attempts).toBe(2);
    expect(job.last_error).toContain("DRIVE_TOKEN_KEY");
    const rooms = new Rooms((id) => roomStoreOf(sql, id));
    expect((await health({ sql, rooms, startedAt: Date.now(), build: "t" })).problems.join(" ")).not.toContain("cleanup");
    await runAllDue(blobs);
    expect((await health({ sql, rooms, startedAt: Date.now(), build: "t" })).problems.join(" ")).toContain("cleanup step(s) of deleted accounts keep failing");
    // the setup fixed: done, gone from the health check
    registerJob(ACCOUNT_CLEANUP_JOB, accountCleanupJob((grant) => revokeSealedGrant({ sql, config, fetch }, grant)));
    await runAllDue(blobs);
    errors.mockRestore();
    [job] = await cleanupJobs([key]);
    expect(job).toBeUndefined();
    expect((await health({ sql, rooms, startedAt: Date.now(), build: "t" })).problems.join(" ")).not.toContain("cleanup");
    rooms.closeAll();
  }, 20_000);

  it("a cleanup job queued before with several steps is split into one job per step", async () => {
    await noCleanupJobs();
    const blobs = memoryBlobs();
    const [a, b] = [randomUUID(), randomUUID()];
    await blobs.put(publicKey(a), Buffer.from("{}"), "application/json");
    await sql`insert into jobs (kind, key, payload, run_after) values (${ACCOUNT_CLEANUP_JOB}, ${`${ACCOUNT_CLEANUP_JOB}:${randomUUID()}`}, ${sql.json({ grants: [], snapshots: [a, b] })}, now())`;
    registerJob(ACCOUNT_CLEANUP_JOB, accountCleanupJob(async () => true));
    await runAllDue(blobs);
    expect(await blobs.has(publicKey(a))).toBe(false);
    expect(await cleanupJobs([`${ACCOUNT_CLEANUP_JOB}:snapshot:${a}`, `${ACCOUNT_CLEANUP_JOB}:snapshot:${b}`])).toHaveLength(0);
  });

  it("a public snapshot write under way when the account is deleted: removed after it lands, not before (found in review)", async () => {
    const row = await userOf(sql, person());
    const [scene] = await sql<{ id: string }[]>`insert into scenes (owner_id, name, name_key, link_access) values (${row.id}, 'Pub', 'pub', 'read') returning id`;
    const blobs = memoryBlobs();
    let land!: () => void;
    const landed = new Promise<void>((resolve) => (land = resolve));
    let putStarted!: () => void;
    const putting = new Promise<void>((resolve) => (putStarted = resolve));
    const slow = {
      ...blobs,
      put: async (key: string, body: Uint8Array, type: string) => {
        putStarted();
        await landed;
        await blobs.put(key, body, type);
      },
    };
    const rooms = new Rooms((id) => roomStoreOf(sql, id));
    const snapshots = new PublicSnapshots({ sql, rooms, blobs: slow });
    const writing = snapshots.refresh(scene.id).catch(() => null);
    await putting;
    const ctx = { sql, rooms, blobs: slow, googleApiBase: "", snapshots };
    const deleting = deleteAccount(ctx as any, row);
    // the deletion runs as far as it can (removed at once: done; in line behind the write: waiting for it)
    await Promise.race([deleting, pause(500)]);
    land(); // the PUT lands after the scene's rows are gone
    await writing;
    await deleting;
    expect(await blobs.has(publicKey(scene.id))).toBe(false);
    snapshots.stop();
    rooms.closeAll();
  });

  it("a deletion that commits nothing queues nothing; one without sessions or public scenes needs no job", async () => {
    const row = await userOf(sql, person());
    await sql`delete from jobs where kind = ${ACCOUNT_CLEANUP_JOB}`;
    const ctx = { sql, rooms: new Rooms((id) => roomStoreOf(sql, id)), blobs: memoryBlobs(), googleApiBase: "" };
    await deleteAccount(ctx as any, row);
    expect(await sql`select 1 from jobs where kind = ${ACCOUNT_CLEANUP_JOB}`).toHaveLength(0);
  });
});
