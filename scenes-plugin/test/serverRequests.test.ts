// Kurviq's server under load and at the edges (review round 3, T2): the
// whole-scene gate gives a request's place back when it goes away while it
// waits, a body that never arrives (or a request already gone) never holds
// it; a socket's outgoing buffer has a ceiling; a queued request is refused
// once its account signed out everywhere; a private cloud scene's short link
// names it only for its people; a public snapshot written while its scene is
// deleted doesn't stay behind; the blob route never takes a missing bucket for
// "not there"; a Drive file with entries that name no element removes nothing.

import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { admitted, handleApi, readAdmitted, wholeScenes } from "../../online/server/src/api";
import { connect, migrate } from "../../online/server/src/db";
import { tokenKeysOf } from "../../online/server/src/driveToken";
import { signBlob } from "../../online/server/src/edge";
import { Gate, HttpError, readBody } from "../../online/server/src/http";
import { keptIds, mergeChanges, splitDriveEntries, withKept, driveStateOf } from "../../online/server/src/importRules";
import { BACKPRESSURE, backpressure, drainOf, sent } from "../../online/server/src/live";
import { handlePubApi } from "../../online/server/src/pubLinks";
import { PublicSnapshots, publicKey } from "../../online/server/src/publicSnapshot";
import { memoryBlobs } from "../../online/server/src/r2";
import { LANDED_DAYS } from "../../online/server/src/retention";
import { Rooms, roomStoreOf } from "../../online/server/src/room/rooms";
import { createSession, sessionCookieName } from "../../online/server/src/sessions";
import { forgetUserCache, userOf } from "../../online/server/src/store";
import { handleBlobs } from "../../online/worker/blobs";
import { LANDED_KNOWN_MS } from "../src/online/liveDoc";

import type { Sql } from "../../online/server/src/db";
import type { DriveState } from "../../online/server/src/importRules";
import type { El } from "../../online/server/src/room/core";

const rect = (id: string, version = 1) => ({ id, type: "rectangle", version, versionNonce: version, x: 0 }) as unknown as El;

/** a request whose body comes later (or never), as node:http hands it over */
const pendingRequest = (headers: Record<string, string> = { "content-length": "100" }) => Object.assign(new PassThrough(), { method: "PUT", headers });

describe("the gate: a request that goes away while it waits", () => {
  it("leaves the queue, is never run, and the runs behind it get its turn (found in review: its place was held for good)", async () => {
    const gate = new Gate(1, 4, 10);
    let release!: () => void;
    const first = gate.run(() => new Promise<void>((resolve) => (release = resolve)), 10);
    const gone = new AbortController();
    const ran: string[] = [];
    const leaving = gate.run(async () => void ran.push("gone"), 10, gone.signal);
    const behind = gate.run(async () => void ran.push("behind"), 10);
    gone.abort();
    await expect(leaving).rejects.toMatchObject({ status: 499 });
    release();
    await Promise.all([first, behind]);
    expect(ran).toEqual(["behind"]);
    // all of its weight is free again
    expect(await gate.run(async () => "free", 10)).toBe("free");
  });

  it("a request gone before it asks is refused at once, taking nothing", async () => {
    const gate = new Gate(1, 1);
    const gone = new AbortController();
    gone.abort();
    await expect(gate.run(async () => "never", 0, gone.signal)).rejects.toMatchObject({ status: 499 });
    expect(await gate.run(async () => "free")).toBe("free");
  });

  it("over real HTTP: a save queued behind a full gate whose client disconnects is never read, and the gate is whole again", async () => {
    const releases: Array<() => void> = [];
    const held = Array.from({ length: 4 }, () => wholeScenes.run(() => new Promise<void>((resolve) => releases.push(resolve))));
    await vi.waitFor(() => expect(releases).toHaveLength(4));
    let outcome: unknown = null;
    let ran = false;
    const settled = new Promise<void>((resolve) => {
      const server = http.createServer((req, res) => {
        admitted(req, async () => {
          ran = true;
          return readAdmitted(req);
        })
          .catch((error) => (outcome = error))
          .finally(() => {
            res.destroy();
            server.close();
            resolve();
          });
      });
      server.listen(0, "127.0.0.1", () => {
        const socket = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1", () => {
          socket.write("PUT /api/scenes/x HTTP/1.1\r\nHost: kurviq\r\nContent-Length: 1000\r\n\r\n{");
          setTimeout(() => socket.destroy(), 50); // gone while it waits for the gate
        });
      });
    });
    await settled; // refused while still queued: nothing released the gate yet
    expect(ran).toBe(false);
    expect(outcome).toMatchObject({ status: 499 });
    releases.forEach((release) => release());
    await Promise.all(held);
    expect(await wholeScenes.run(async () => "free", 60 * 1024 * 1024)).toBe("free");
  });
});

describe("reading a request's body", () => {
  it("refuses a request already gone (found in review: it waited forever, holding the gate)", async () => {
    const req = pendingRequest();
    req.destroy();
    await expect(readBody(req as any, 1_000)).rejects.toMatchObject({ status: 499 });
  });

  it("refuses a request that goes away half-way", async () => {
    const req = pendingRequest();
    const reading = readBody(req as any, 1_000);
    req.write("{");
    req.destroy();
    await expect(reading).rejects.toMatchObject({ status: 499 });
  });

  it("refuses a body that doesn't arrive by the deadline (408), and still reads one that does", async () => {
    const slow = pendingRequest();
    const reading = readBody(slow as any, 1_000, { deadlineMs: 30 });
    slow.write("{");
    await expect(reading).rejects.toBeInstanceOf(HttpError);
    await expect(reading).rejects.toMatchObject({ status: 408 });
    const quick = Object.assign(Readable.from([Buffer.from('{"a":1}')]), { headers: {} });
    expect((await readBody(quick as any, 1_000, { deadlineMs: 1_000 })).toString()).toBe('{"a":1}');
  });
});

describe("outgoing backpressure: a ceiling", () => {
  it("closes a socket whose buffer grows past MAX_BYTES even while it drains a little (found in review: no bound)", () => {
    const drain = drainOf(0);
    let buffered = 0;
    let verdict = "send";
    for (let t = 0; t < 3_600_000 && verdict !== "close"; t += 1_000) {
      verdict = backpressure({ t: "applied" }, buffered, drain, t);
      sent(drain, 1024 * 1024); // 1 MiB a second in
      buffered = Math.max(0, buffered + 1024 * 1024 - 64 * 1024); // 64 KiB a second out
    }
    expect(verdict).toBe("close");
    expect(buffered).toBeLessThanOrEqual(BACKPRESSURE.maxBytes + 2 * 1024 * 1024);
  });

  it("keeps a whole scene's init (30 MB) draining on a slow link", () => {
    const drain = drainOf(0);
    sent(drain, 30 * 1024 * 1024);
    expect(backpressure({ t: "applied" }, 30 * 1024 * 1024 - 100_000, drain, 10_000)).toBe("send");
  });
});

describe("the Drive import: entries that name no element", () => {
  const known = (stamps: Record<string, [number, number, number]>): DriveState => ({ elements: stamps, appState: {}, base: Object.fromEntries(Object.keys(stamps).map((id) => [id, rect(id)])) });

  it("make that merge take nothing as removed, and keep what was noted of the missing ones (found in review)", () => {
    const state = known({ a: [1, 1, 1], b: [1, 1, 1] });
    const current = new Map([["a", rect("a")], ["b", rect("b")]]);
    // b's entry lost its id: it may be any element
    const split = splitDriveEntries([rect("a"), { type: "rectangle", version: 2 }]);
    expect(split.unidentified).toBe(true);
    const kept = keptIds(split.elements, split.kept, split.unidentified, state);
    expect(mergeChanges(split.elements, state, current, new Map(), kept)).toEqual([]);
    expect(mergeChanges(split.elements, state, current, new Map(), split.kept)).toEqual([expect.objectContaining({ fields: ["isDeleted"] })]);
    const after = withKept(driveStateOf(split.elements, {}, () => 1), state, kept);
    expect(after.elements.b).toEqual([1, 1, 1]);
    // a file whose odd entries all have ids: removals as before
    const clean = splitDriveEntries([rect("a"), "x" as unknown]);
    expect(keptIds(clean.elements, clean.kept, false, state)).toBe(clean.kept);
  });
});

describe("how long batch ids are kept", () => {
  it("as long as the app asks about them (60 days on both sides)", () => {
    expect(LANDED_DAYS).toBe(60);
    expect(LANDED_KNOWN_MS).toBeLessThan(LANDED_DAYS * 86_400_000);
  });
});

describe("the Worker's blob route", () => {
  const secret = "blob-secret";
  const ask = async (env: Record<string, unknown>, method: string, key: string) => {
    const pathName = `/internal/blob/files/${key}`;
    const headers = await signBlob(secret, { method, path: pathName, body: null });
    const url = new URL(`https://kurviq.test${pathName}`);
    return (await handleBlobs(new Request(url, { method, headers }), { EDGE_SECRET: secret, ...env } as any, url))!;
  };
  const key = publicKey(randomUUID());

  it("answers 503 without its bucket binding, never 404 (a removal or lookup is never taken for done)", async () => {
    for (const method of ["GET", "HEAD", "DELETE"]) {
      expect((await ask({}, method, key)).status).toBe(503);
    }
  });

  it("marks the bucket's own 404", async () => {
    const bucket = { get: async () => null, head: async () => null };
    const answer = await ask({ FILES: bucket }, "GET", key);
    expect(answer.status).toBe(404);
    expect(answer.headers.get("X-Kurviq-Blob")).toBe("absent");
  });
});

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));
const ORIGIN = "https://kurviq.com";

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

describe.skipIf(!BASE)("server requests in Postgres", () => {
  const dbName = `kurviq_t2_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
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

  const person = () => ({ sub: randomUUID(), email: `${randomUUID()}@example.test`, name: null, avatar: null, verified: true, signedInAt: Date.now() - 60_000 });
  const accountOf = async (who: ReturnType<typeof person>) => (await userOf(sql, who)).id;
  const sceneOf = async (ownerId: string, link = "none") => {
    const name = `Plan ${randomUUID().slice(0, 6)}`;
    const [row] = await sql<{ id: string }[]>`
      insert into scenes (owner_id, name, name_key, link_access) values (${ownerId}, ${name}, ${name.toLowerCase()}, ${link}) returning id`;
    return row.id;
  };
  const call = async (who: ReturnType<typeof person> | null, method: string, route: string, req: any = requestOf(method)) => {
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

  it("a read queued when its account signs out everywhere is refused (401), nothing served (found in review)", async () => {
    const owner = person();
    const ownerId = await accountOf(owner);
    const id = await sceneOf(ownerId);
    const release = await holdGate();
    const reading = call(owner, "GET", `/api/scenes/${id}`);
    await settle();
    await sql`update users set signed_out_at = now() where id = ${ownerId}`;
    await release();
    expect(await reading).toMatchObject({ status: 401, body: { notConnected: true } });
  });

  it("a scene creation queued when its account signs out everywhere makes no scene", async () => {
    const owner = person();
    const ownerId = await accountOf(owner);
    const release = await holdGate();
    const creating = call(owner, "POST", "/api/scenes", requestOf("POST", { name: "Late plan" }));
    await settle();
    await sql`update users set signed_out_at = now() where id = ${ownerId}`;
    await release();
    expect(await creating).toMatchObject({ status: 401 });
    expect(await sql`select id from scenes where owner_id = ${ownerId}`).toEqual([]);
  });

  it("a short link of a private cloud scene: its id for its people signed in, {private: true} for everyone else", async () => {
    const owner = person();
    const ownerId = await accountOf(owner);
    const secret = await sceneOf(ownerId);
    const name = `team-${secret.slice(0, 6)}`;
    await sql`insert into pub_links (name, file_id) values (${name}, ${secret})`;
    const keys = tokenKeysOf(randomBytes(32).toString("base64"));
    const cookieOf = async (userId: string) => `${sessionCookieName(ORIGIN)}=${await createSession(sql, keys, { userId, kind: "web", origin: null, refreshToken: "r", drive: false })}`;
    const pub = (cookie?: string) =>
      handlePubApi({ sql, googleApiBase: "http://google.invalid", publicOrigin: ORIGIN }, new Request(`${ORIGIN}/api/pub/${name}`, { headers: cookie ? { Cookie: cookie } : {} }));
    const mine = (await pub(await cookieOf(ownerId)))!;
    expect(mine.status).toBe(200);
    expect(await mine.json()).toEqual({ fileId: secret });
    for (const cookie of [undefined, await cookieOf(await accountOf(person()))]) {
      const other = (await pub(cookie))!;
      expect(other.status).toBe(404);
      const body = await other.text();
      expect(JSON.parse(body)).toMatchObject({ private: true });
      expect(body).not.toContain(secret);
    }
  });

  it("a public snapshot written while its scene is deleted doesn't stay behind; a removal waits for the write under way", async () => {
    const ownerId = await accountOf(person());
    const id = await sceneOf(ownerId, "read");
    let landPut!: () => void;
    const slowBlobs = memoryBlobs();
    const put = slowBlobs.put;
    const delayed = {
      ...slowBlobs,
      put: async (key: string, body: Uint8Array, type: string) => {
        await new Promise<void>((resolve) => (landPut = resolve));
        await put(key, body, type);
      },
    };
    const snapshots = new PublicSnapshots({ sql, rooms, blobs: delayed });
    const writing = snapshots.refresh(id);
    await vi.waitFor(() => expect(landPut).toBeTypeOf("function"));
    await sql`delete from scenes where id = ${id}`; // the account's deletion takes its scenes
    landPut();
    expect(await writing).toBeNull();
    expect(slowBlobs.keys()).not.toContain(publicKey(id));

    // removeSnapshot runs after a write under way (in line with the writes)
    const other = await sceneOf(ownerId, "read");
    landPut = undefined as any;
    const second = snapshots.refresh(other);
    await vi.waitFor(() => expect(landPut).toBeTypeOf("function"));
    const removing = snapshots.removeSnapshot(other);
    landPut();
    await second;
    await removing;
    expect(slowBlobs.keys()).not.toContain(publicKey(other));
    snapshots.stop();
  });
});
