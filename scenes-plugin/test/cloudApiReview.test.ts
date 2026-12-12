// The scene API, sharing, account and Worker proxy after the code review of
// Kurviq cloud scenes: PATCH changes only what it names and authorizes all of
// it first, the sharing switches don't overwrite each other, "seen" marks only
// for real threads, an address that moved doesn't break an account, a deleted
// account isn't made again by a late request and its deletion finishes the
// security steps when R2 fails, short links don't name private scenes, one
// renderer fetches only the images a scene shows, credentials stay out of the
// logs, whole scenes go through a gate, the Worker passes the server's own
// 503 on and caches its health.
//
// The Postgres part needs a Postgres where it may make a scratch database:
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
import { randomUUID } from "node:crypto";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { authorKey } from "../../scenes-mcp/sceneComments.mjs";
import { handleAccount } from "../../online/server/src/account";
import { completeScene, renderScene } from "../../online/server/src/driveBackup";
import { handleApi, sceneChangesOf } from "../../online/server/src/api";
import { handleImport } from "../../online/server/src/importApi";
import { connect, migrate } from "../../online/server/src/db";
import { Gate, HttpError, redactCredentials } from "../../online/server/src/http";
import { handlePubApi } from "../../online/server/src/pubLinks";
import { publicKey } from "../../online/server/src/publicSnapshot";
import { fileKey, memoryBlobs } from "../../online/server/src/r2";
import { Rooms, roomStoreOf } from "../../online/server/src/room/rooms";
import { liveFileIds, renderSceneFile } from "../../online/server/src/sceneFile";
import { handleSharing, sharingChangesOf } from "../../online/server/src/sharing";
import { forgetUserCache, loadState, userOf } from "../../online/server/src/store";
import { seal } from "../../online/worker/auth";
import { handleCloud, HEALTH_CACHE_SECONDS } from "../../online/worker/cloud";
import { forgetServerSessions, forgetServerSessionsOf, sessionFromServer } from "../../online/worker/serverSession";

import type { Sql } from "../../online/server/src/db";
import type { El } from "../../online/server/src/room/core";

// the Worker's modules import Durable Object classes (online/worker/stats.ts)
vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const ORIGIN = "https://kurviq.com";

describe("a scene's PATCH: what it may change", () => {
  it("takes a name and/or a restore; nothing, link access or anything else is refused", () => {
    expect(sceneChangesOf({ name: "Plan" })).toEqual({ name: "Plan", restore: false });
    expect(sceneChangesOf({ trashed: false })).toEqual({ name: null, restore: true });
    for (const body of [{}, { linkAccess: "read" }, { trashed: true }, { name: "Plan", linkAccess: "read" }, { name: "" }]) {
      expect(() => sceneChangesOf(body)).toThrow(HttpError);
    }
  });
});

describe("the sharing switches", () => {
  it("set only the columns the change names", () => {
    expect(sharingChangesOf({ membersEnabled: false })).toEqual({ members_enabled: false });
    expect(sharingChangesOf({ linkAccess: "none" })).toEqual({ link_access: "none" });
    expect(sharingChangesOf({})).toEqual({});
  });
});

describe("credentials in logs", () => {
  it("blanks agents' upload tokens and pairing keys in paths and error texts, keeps the rest", () => {
    expect(redactCredentials("/mcp/upload/v1.abcDEF123-_secret")).toBe("/mcp/upload/[redacted]");
    expect(redactCredentials("/mcp/k3y-0f-the-pairing/upload")).toBe("/mcp/[redacted]/upload");
    expect(redactCredentials("/live/AbCdEfGhIjKlMnOpQrStUvWxYz012345")).toBe("/live/[redacted]");
    expect(redactCredentials("Error: fetch https://kurviq.com/mcp/upload/tok.en?x=1 failed")).toBe("Error: fetch https://kurviq.com/mcp/upload/[redacted]?x=1 failed");
    expect(redactCredentials("/mcp")).toBe("/mcp");
    expect(redactCredentials("/mcp/upload")).toBe("/mcp/upload");
    expect(redactCredentials("/api/scenes/0f1e2d3c-4b5a-4968-8776-655443322110")).toBe("/api/scenes/0f1e2d3c-4b5a-4968-8776-655443322110");
  });
});

describe("the gate for whole scenes", () => {
  it("runs at most `size` at once, lets `queue` more wait their turn and refuses the rest (503 busy)", async () => {
    const gate = new Gate(2, 1);
    let running = 0;
    let most = 0;
    const releases: Array<() => void> = [];
    const work = () =>
      gate.run(async () => {
        running++;
        most = Math.max(most, running);
        await new Promise<void>((resolve) => releases.push(resolve));
        running--;
        return "done";
      });
    const runs = [work(), work(), work()];
    await expect(work()).rejects.toMatchObject({ status: 503, extra: { busy: true } });
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases.shift()!();
    await vi.waitFor(() => expect(releases).toHaveLength(2)); // the waiting one got its turn
    releases.splice(0).forEach((release) => release());
    expect(await Promise.all(runs)).toEqual(["done", "done", "done"]);
    expect(most).toBe(2);
    expect(await gate.run(async () => "again")).toBe("again"); // every place given back
  }, 10_000);
});

describe("the files a scene shows", () => {
  it("are those of its live image elements", () => {
    const el = (id: string, fileId: string, isDeleted = false): El => ({ id, type: "image", fileId, isDeleted, version: 1, versionNonce: 1 });
    expect([...liveFileIds({ elements: new Map([["a", el("a", "f1")], ["b", el("b", "f2", true)], ["c", { id: "c", type: "rectangle", version: 1, versionNonce: 1 }]]) })]).toEqual(["f1"]);
  });
});

describe("the Worker's proxy to the server", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const COOKIE_KEY = Buffer.alloc(32, 5).toString("base64");
  const env = { COOKIE_KEY, CLOUD_SCENES: "on", CLOUD_ORIGIN: "http://server.test", EDGE_SECRET: "edge-secret", SERVER_STATE: "off" } as any;

  it("passes the server's own 503 (busy) on, and turns a gateway failure into \"can't be reached\"", async () => {
    const session = { a: "t", ae: Date.now() + 60_000, r: "r", drive: false, sub: "sub-proxy", user: { email: "p@example.com", name: "P", verified: true } };
    const cookie = `kq_google=${await seal(env, session, "kq_google")}`;
    const url = new URL(`${ORIGIN}/api/account/export`);
    const ask = async () => (await handleCloud(new Request(url, { headers: { Cookie: cookie } }), env, url))!;
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ error: "Kurviq is making other downloads right now", busy: true }), { status: 503, headers: { "Content-Type": "application/json", "Set-Cookie": "x=1" } }));
    const busy = await ask();
    expect(busy.status).toBe(503);
    expect(await busy.json()).toMatchObject({ busy: true });
    expect(busy.headers.get("Set-Cookie")).toBeNull();
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("<html>Bad gateway</html>", { status: 502, headers: { "Content-Type": "text/html" } }));
    const down = await ask();
    expect(down.status).toBe(502);
    expect(await down.json()).toMatchObject({ offline: true });
  });

  it("caches the public health answer a few seconds at the edge", async () => {
    const stored = new Map<string, Response>();
    vi.stubGlobal("caches", {
      default: {
        match: async (key: Request) => stored.get(key.url)?.clone(),
        put: async (key: Request, response: Response) => {
          stored.set(key.url, response);
        },
      },
    });
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ ok: true, rooms: 3 }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const url = new URL(`${ORIGIN}/api/health`);
    for (let i = 0; i < 3; i++) {
      const res = (await handleCloud(new Request(url), env, url))!;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true }); // no details in public
      expect(res.headers.get("Cache-Control")).toBe(`public, max-age=${HEALTH_CACHE_SECONDS}`);
    }
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it("drops the sessions it keeps of a deleted account", async () => {
    forgetServerSessions();
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ session: { a: "t", ae: Date.now() + 600_000, drive: false, sub: "sub-gone", user: { email: "g@example.com", name: "G", verified: true } } }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    const stateEnv = { SERVER_STATE: "on", CLOUD_ORIGIN: "http://server.test", EDGE_SECRET: "edge-secret" };
    const ask = { token: "kq1.token", local: false };
    await sessionFromServer(stateEnv, ask);
    await sessionFromServer(stateEnv, ask);
    expect(fetched).toHaveBeenCalledTimes(1); // kept
    forgetServerSessionsOf("sub-other");
    await sessionFromServer(stateEnv, ask);
    expect(fetched).toHaveBeenCalledTimes(1);
    forgetServerSessionsOf("sub-gone");
    await sessionFromServer(stateEnv, ask);
    expect(fetched).toHaveBeenCalledTimes(2); // asked again
  });
});

// -----------------------------------------------------------------------------
// with a real Postgres
// -----------------------------------------------------------------------------

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

type Person = { sub: string; email: string; name: string | null; avatar: string | null; verified: boolean };

/** a request with a JSON body */
const requestOf = (method: string, body?: unknown) => Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: { "content-type": "application/json" } });

const responseOf = () => {
  const out = { status: 0, body: "" as string };
  const res = {
    headersSent: false,
    writeHead(status: number) {
      out.status = status;
      this.headersSent = true;
      return this;
    },
    setHeader() {},
    write() {
      return true;
    },
    end(text?: string | Uint8Array) {
      out.body = text ? Buffer.from(text).toString() : "";
    },
  };
  return { res, out };
};

describe.skipIf(!BASE)("the scene API and sharing in Postgres", () => {
  const dbName = `kurviq_g3_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let admin: Sql;
  let sql: Sql;
  let rooms: Rooms;
  const blobs = memoryBlobs();
  const ctx = () => ({ sql, rooms, blobs, googleApiBase: "http://google.invalid", snapshots: { refresh: async () => null, read: async () => null } }) as any;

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

  const person = (email = `${randomUUID()}@example.test`): Person => ({ sub: randomUUID(), email, name: null, avatar: null, verified: true });
  const accountOf = async (who: Person) => (await userOf(sql, who)).id;

  const sceneOf = async (ownerId: string, { link = "none", name = `Plan ${randomUUID().slice(0, 6)}`, trashed = false } = {}) => {
    const [row] = await sql<{ id: string }[]>`
      insert into scenes (owner_id, name, name_key, link_access, trashed_at) values (${ownerId}, ${name}, ${name.toLowerCase()}, ${link}, ${trashed ? new Date() : null}) returning id`;
    return row.id;
  };
  const member = async (sceneId: string, who: Person, role: string) => {
    await sql`insert into scene_members (scene_id, user_id, email, role, accepted_at) values (${sceneId}, ${await accountOf(who)}, ${who.email}, ${role}, now())`;
  };

  /** a call to a route: status and JSON body (an HttpError: its status) */
  const call = async (handler: typeof handleApi | typeof handleSharing, who: Person | null, method: string, route: string, req: any = requestOf(method)) => {
    const { res, out } = responseOf();
    try {
      await handler(ctx(), { user: who, ip: "" } as any, req, res as any, new URL(route, "http://kurviq"));
    } catch (error) {
      if (error instanceof HttpError) {
        return { status: error.status, body: { error: error.message, ...error.extra } as any };
      }
      throw error;
    }
    return { status: out.status, body: out.body ? JSON.parse(out.body) : null };
  };
  const sceneRow = async (id: string) => (await sql<{ name: string; link_access: string; members_enabled: boolean; trashed_at: Date | null }[]>`select * from scenes where id = ${id}`)[0];

  it("PATCH /api/scenes/<id>: nothing to change tells nothing; every change is allowed before any is made; link access only through /sharing", async () => {
    const owner = person();
    const editor = person();
    const stranger = person();
    const id = await sceneOf(await accountOf(owner), { name: "Secret plan" });
    await member(id, editor, "write");
    // a stranger who knows the id: no name, no version, no link access
    for (const body of [{}, { linkAccess: "read" }]) {
      const res = await call(handleApi, stranger, "PATCH", `/api/scenes/${id}`, requestOf("PATCH", body));
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain("Secret plan");
    }
    expect((await call(handleApi, stranger, "PATCH", `/api/scenes/${id}`, requestOf("PATCH", { name: "Mine" }))).status).toBe(404);
    // an editor may rename but not restore (the owner's): refused as a whole, the name stays
    const both = await call(handleApi, editor, "PATCH", `/api/scenes/${id}`, requestOf("PATCH", { name: "Renamed", trashed: false }));
    expect(both.status).toBe(403);
    expect((await sceneRow(id)).name).toBe("Secret plan");
    // the owner: link access is not changed here any more
    expect((await call(handleApi, owner, "PATCH", `/api/scenes/${id}`, requestOf("PATCH", { linkAccess: "write" }))).status).toBe(400);
    expect((await sceneRow(id)).link_access).toBe("none");
    await sql`update scenes set trashed_at = now() where id = ${id}`;
    const restored = await call(handleApi, owner, "PATCH", `/api/scenes/${id}`, requestOf("PATCH", { trashed: false, name: "Plan B" }));
    expect(restored).toMatchObject({ status: 200, body: { name: "Plan B" } });
    expect((await sceneRow(id)).trashed_at).toBeNull();
  });

  it("PATCH …/sharing: two tabs switching different things keep both changes (no stale value written back)", async () => {
    const owner = person();
    const id = await sceneOf(await accountOf(owner), { link: "write" });
    // tab 1 turns the people added off; its body arrives late (its scene was read before tab 2's change)
    const slow = Object.assign(new PassThrough(), { method: "PATCH", headers: { "content-type": "application/json" } });
    const first = call(handleSharing, owner, "PATCH", `/api/scenes/${id}/sharing`, slow);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // tab 2 turns link access off
    expect((await call(handleSharing, owner, "PATCH", `/api/scenes/${id}/sharing`, requestOf("PATCH", { linkAccess: "none" }))).status).toBe(200);
    slow.end(JSON.stringify({ membersEnabled: false }));
    expect((await first).status).toBe(200);
    expect(await sceneRow(id)).toMatchObject({ link_access: "none", members_enabled: false });
    expect((await call(handleSharing, owner, "PATCH", `/api/scenes/${id}/sharing`, requestOf("PATCH", {}))).status).toBe(400);
  });

  it("PUT …/reads keeps marks only for threads the scene has", async () => {
    const owner = person();
    const ownerId = await accountOf(owner);
    const id = await sceneOf(ownerId, { link: "read" });
    const now = Date.now();
    const comment = { id: "thread-real1", by: { key: await authorKey(owner.email), name: "O" }, at: now, u: now, text: "hi", pin: { x: 0, y: 0 } };
    await sql`insert into scene_docs (scene_id, seq, doc) values (${id}, 0, ${sql.json({ kurviqComments: [comment] } as any)})`;
    const reader = person();
    const threads = Object.fromEntries([["thread-real1", now], ...Array.from({ length: 50 }, (_, i) => [`thread-fake${i}`, now])]);
    expect((await call(handleSharing, reader, "PUT", `/api/scenes/${id}/reads`, requestOf("PUT", { threads }))).status).toBe(200);
    const rows = await sql<{ thread_id: string }[]>`select thread_id from comment_reads where scene_id = ${id}`;
    expect(rows.map((row) => row.thread_id)).toEqual(["thread-real1"]);
  });

  it("an address that moved: signing in under the new one, or being added under it, doesn't break the account", async () => {
    const owner = person();
    const ownerId = await accountOf(owner);
    const old = `old-${randomUUID()}@example.test`;
    const ann = person(old);
    const s1 = await sceneOf(ownerId);
    const s2 = await sceneOf(ownerId);
    await member(s1, ann, "write");
    await member(s2, ann, "read");
    // the owner adds Ann's new address to s1 before she signs in with it (pending)
    const moved = `new-${randomUUID()}@example.test`;
    expect((await call(handleSharing, owner, "POST", `/api/scenes/${s1}/members`, requestOf("POST", { email: moved, role: "comment" }))).status).toBe(200);
    // her next request, under the new address: her account works, her old entry stays, the new one stays pending
    forgetUserCache();
    const annNow = { ...ann, email: moved };
    const row = await userOf(sql, annNow);
    expect(row.email).toBe(moved);
    expect(await sql`select role from scene_members where scene_id = ${s1} and user_id = ${row.id}`).toEqual([{ role: "write" }]);
    // the owner adds the new address to s2, where she has her old entry: added (unbound), not a server error
    expect((await call(handleSharing, owner, "POST", `/api/scenes/${s2}/members`, requestOf("POST", { email: moved, role: "write" }))).status).toBe(200);
    expect(await sql`select user_id from scene_members where scene_id = ${s2} and lower(email) = ${moved}`).toEqual([{ user_id: null }]);
  });

  it("a short link of a cloud scene only its people may open names no scene; the page asks for its people", async () => {
    const owner = person();
    const ownerId = await accountOf(owner);
    const secret = await sceneOf(ownerId);
    const open = await sceneOf(ownerId, { link: "read" });
    await sql`insert into pub_links (name, file_id) values (${`secret-${secret.slice(0, 6)}`}, ${secret}), (${`open-${open.slice(0, 6)}`}, ${open})`;
    const pub = (name: string) => handlePubApi({ sql, googleApiBase: "http://google.invalid", publicOrigin: ORIGIN }, new Request(`${ORIGIN}/api/pub/${name}`));
    const hidden = (await pub(`secret-${secret.slice(0, 6)}`))!;
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).not.toContain(secret);
    expect(await (await pub(`open-${open.slice(0, 6)}`))!.json()).toEqual({ fileId: open });
    // the Worker's page asks with the person: the owner (or people added) get it, nobody else
    expect(await call(handleSharing, owner, "GET", `/api/scenes/drive/${secret}/scene`)).toMatchObject({ status: 200, body: { id: secret } });
    expect((await call(handleSharing, person(), "GET", `/api/scenes/drive/${secret}/scene`)).status).toBe(404);
    expect((await call(handleSharing, null, "GET", `/api/scenes/drive/${secret}/scene`)).status).toBe(404);
  });

  it("a scene's file fetches and carries only the images its live elements show", async () => {
    const owner = person();
    const id = await sceneOf(await accountOf(owner));
    const image = (elId: string, fileId: string, isDeleted = false) => ({ id: elId, type: "image", fileId, isDeleted, version: 1, versionNonce: 1, index: `a${elId}` });
    await sql`insert into elements (scene_id, id, seq, version, data) values (${id}, 'shown', 0, 1, ${sql.json(image("shown", "file-shown") as any)}), (${id}, 'gone', 0, 1, ${sql.json(image("gone", "file-gone", true) as any)})`;
    for (const [fileId, sha] of [["file-shown", "c".repeat(64)], ["file-gone", "d".repeat(64)], ["file-old", "e".repeat(64)]]) {
      await blobs.put(fileKey(sha), Buffer.from(`png-${sha}`), "image/png");
      await sql`insert into file_blobs (sha256, bytes) values (${sha}, 9) on conflict do nothing`;
      await sql`insert into scene_files (scene_id, file_id, sha256, mime, bytes) values (${id}, ${fileId}, ${sha}, 'image/png', 9)`;
    }
    const asked: string[] = [];
    const counting = {
      ...blobs,
      get: async (key: string) => {
        asked.push(key);
        return blobs.get(key);
      },
    };
    const { text, missing } = await renderSceneFile({ sql, blobs: counting }, id, await loadState(sql, id), "Pictures");
    expect(Object.keys(JSON.parse(text).files)).toEqual(["file-shown"]);
    expect(missing).toEqual([]);
    expect(asked).toEqual([fileKey("c".repeat(64))]);
    // GET /api/scenes/<id>: the same file, read without opening a room
    const read = await call(handleApi, owner, "GET", `/api/scenes/${id}`);
    expect(Object.keys(read.body.files)).toEqual(["file-shown"]);
    expect(rooms.peek(id)).toBeNull();
  });

  it("an image the scene shows but Kurviq doesn't have: served without it (logged once), the Drive backup's attempt fails", async () => {
    const owner = person();
    const id = await sceneOf(await accountOf(owner));
    const image = (elId: string, fileId: string) => ({ id: elId, type: "image", fileId, version: 1, versionNonce: 1, index: `a${elId}` });
    await sql`insert into elements (scene_id, id, seq, version, data) values (${id}, 'here', 0, 1, ${sql.json(image("here", "file-here") as any)}), (${id}, 'lost', 0, 1, ${sql.json(image("lost", "file-lost") as any)}), (${id}, 'noRow', 0, 1, ${sql.json(image("noRow", "file-norow") as any)})`;
    await blobs.put(fileKey("f".repeat(64)), Buffer.from("png-f"), "image/png");
    await sql`insert into file_blobs (sha256, bytes) values (${"f".repeat(64)}, 5), (${"9".repeat(64)}, 5) on conflict do nothing`;
    await sql`insert into scene_files (scene_id, file_id, sha256, mime, bytes) values (${id}, 'file-here', ${"f".repeat(64)}, 'image/png', 5), (${id}, 'file-lost', ${"9".repeat(64)}, 'image/png', 5)`;
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 2; i++) {
      const read = await call(handleApi, owner, "GET", `/api/scenes/${id}`);
      expect(read.status).toBe(200);
      expect(Object.keys(read.body.files)).toEqual(["file-here"]);
    }
    expect(warned.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(id))).toHaveLength(2); // file-lost, file-norow: once each
    warned.mockRestore();
    expect((await renderScene(sql, blobs, { id, name: "Lost" })).missing.sort((a, b) => a.localeCompare(b))).toEqual(["file-lost", "file-norow"]);
    await expect(completeScene(sql, blobs, { id, name: "Lost" })).rejects.toMatchObject({ kind: "other" });
  });

  it("a Drive file with entries that are not valid elements is imported without them; how many is in the answer and the report", async () => {
    const owner = person();
    const driveFileId = `drive${randomUUID().replaceAll("-", "")}`;
    const md5 = "0123456789abcdef0123456789abcdef";
    const google = (async () => new Response(JSON.stringify({ owners: [{ emailAddress: owner.email }], md5Checksum: md5, name: "Old.excalidraw" }), { status: 200 })) as unknown as typeof fetch;
    const rect = { id: "r1", type: "rectangle", x: 0, y: 0, width: 10, height: 10, version: 1, versionNonce: 1 };
    const json = JSON.stringify({ type: "excalidraw", version: 2, elements: [rect, { type: "rectangle" }, null, { id: "x", type: "text", version: "2" }], appState: {}, files: {} });
    const req = Object.assign(requestOf("POST", { driveFileId, name: "Old.excalidraw", md5, json }), { headers: { "content-type": "application/json", "x-google-token": "ya29.token-for-test" } });
    const { res, out } = responseOf();
    await handleImport({ ...ctx(), fetch: google }, { user: owner, ip: "" } as any, req as any, res as any, new URL("/api/scenes/import", "http://kurviq"));
    expect(out.status).toBe(200);
    const answer = JSON.parse(out.body);
    expect(answer).toMatchObject({ status: "imported", dropped: 3 });
    expect([...(await loadState(sql, answer.id)).elements.keys()]).toEqual(["r1"]);
    const listed = await call(handleImport as any, owner, "GET", "/api/scenes/imports");
    expect(listed.body.imports[0]).toMatchObject({ driveFileId, detail: "imported", dropped: 3 });
  });

  it("deleting an account: committed, then sockets, the grant and the rest are done even when R2 fails", async () => {
    const owner = person();
    const ownerId = await accountOf(owner);
    const id = await sceneOf(ownerId, { link: "read" });
    await sql`update scenes set public_seq = 0 where id = ${id}`;
    await blobs.put(publicKey(id), Buffer.from("{}"), "application/json");
    const failing = { ...blobs, remove: async () => Promise.reject(new Error("R2 is away")) };
    let revoked = 0;
    const revokeGrant = async () => async () => {
      revoked++;
      return true;
    };
    const accountCtx = { ...ctx(), blobs: failing, revokeGrant };
    const { res, out } = responseOf();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await handleAccount(accountCtx, { user: owner, ip: "" } as any, requestOf("DELETE", { email: owner.email }) as any, res as any, new URL("/api/account", "http://kurviq"));
    errors.mockRestore();
    expect(out.status).toBe(200);
    expect(JSON.parse(out.body)).toMatchObject({ deleted: true, scenes: 1, revoked: true, cleanupFailed: ["removing a public snapshot"] });
    expect(revoked).toBe(1);
    expect(await sql`select 1 from users where id = ${ownerId}`).toHaveLength(0);
    // a request still under way doesn't make it again
    await expect(userOf(sql, owner)).rejects.toMatchObject({ status: 401 });
    await expect(userOf(sql, { ...owner, signedInAt: Date.now() - 60_000 })).rejects.toMatchObject({ status: 401 }); // a sign-in from before
    // a sign-in made after the deletion (the Worker's, SERVER_STATE off) makes a new, empty account
    const again = await userOf(sql, { ...owner, signedInAt: Date.now() + 1 });
    expect(again.id).not.toBe(ownerId);
  });
});
