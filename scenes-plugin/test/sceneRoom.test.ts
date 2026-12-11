// The retired live sync's scene objects (online/worker/sceneRoom.ts): no live
// sync any more (410), storage untouched, and the owners' read-only export
// GET /live/export/<id> (only CLOUD_OWNERS, signed in).
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));

import { sessionCookie } from "../../online/worker/auth";
import { SceneRoom, handleSceneExport } from "../../online/worker/sceneRoom";

const OBJECT_ID = "b8".repeat(32);

/** an old object's storage: SQLite tables, one KV key, an alarm */
const oldObject = () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE batches (seq INTEGER PRIMARY KEY, at INTEGER, state TEXT, data BLOB);
  `);
  db.prepare("INSERT INTO meta (k, v) VALUES ('fileId', 'file-0123456789')").run();
  db.prepare("INSERT INTO batches (seq, at, state, data) VALUES (1, 5, 'pending', ?)").run(new Uint8Array([1, 2, 3]));
  const ctx = {
    id: { toString: () => OBJECT_ID },
    storage: {
      sql: {
        exec: (query: string, ...bindings: unknown[]) => {
          const rows = db.prepare(query).all(...(bindings as any[]));
          return { toArray: () => rows };
        },
      },
      list: async () => new Map<string, unknown>([["old-key", "old-value"]]),
      getAlarm: async () => 1234,
    },
  };
  const snapshot = () => JSON.stringify([db.prepare("SELECT * FROM meta").all(), db.prepare("SELECT seq, at, state FROM batches").all()]);
  return { room: new SceneRoom(ctx as any, {} as any), snapshot };
};

const key = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");

describe("the retired scene object", () => {
  it("answers everything but the export with 410", async () => {
    const { room } = oldObject();
    for (const [method, path] of [["POST", "/drain"], ["POST", "/forget"], ["GET", "/"]]) {
      const res = await room.fetch(new Request(`https://scene${path}`, { method }));
      expect(res.status, path).toBe(410);
    }
  });

  it("exports what it holds, read only", async () => {
    const { room, snapshot } = oldObject();
    const before = snapshot();
    const res = await room.fetch(new Request("https://scene/export"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.id).toBe(OBJECT_ID);
    expect(Object.keys(body.tables)).toEqual(["batches", "meta"]);
    expect(body.tables.meta).toEqual({ count: 1, rows: [{ k: "fileId", v: "file-0123456789" }] });
    expect(body.tables.batches.rows[0]).toMatchObject({ seq: 1, state: "pending", data: { base64: "AQID" } });
    expect(body.kv).toEqual({ "old-key": "old-value" });
    expect(body.alarm).toBe(1234);
    expect(snapshot()).toBe(before);
  });
});

describe("GET /live/export/<id>", () => {
  const setup = async (email: string | null) => {
    const env: any = { GOOGLE_CLIENT_SECRET: "secret", COOKIE_KEY: key(), CLOUD_OWNERS: "Owner@Example.test, other@example.test" };
    const asked: string[] = [];
    env.SCENE = {
      idFromString: (hex: string) => {
        if (hex.length !== 64) {
          throw new Error("bad id");
        }
        return hex;
      },
      get: (id: string) => ({
        fetch: async (url: string) => {
          asked.push(`${id} ${url}`);
          return Response.json({ id, tables: {} });
        },
      }),
    };
    const headers = new Headers();
    if (email) {
      const set = await sessionCookie(new Request("https://kurviq.com/"), env, {
        a: "access",
        ae: Date.now() + 3_600_000,
        r: "refresh",
        user: { email, name: "N" } as any,
        drive: true,
        sub: "sub-1",
        iat: Date.now(),
      });
      headers.set("Cookie", set.split(";")[0]);
    }
    const get = (path: string, method = "GET") => handleSceneExport(new Request(`https://kurviq.com${path}`, { method, headers }), env);
    return { get, asked };
  };

  it("is not this route for other paths", async () => {
    const { get } = await setup("owner@example.test");
    expect(await get("/live/abcdef")).toBeNull();
    expect(await get("/live/drain")).toBeNull();
  });

  it("gives an owner the object's dump", async () => {
    const { get, asked } = await setup("owner@example.test");
    const res = (await get(`/live/export/${OBJECT_ID}`))!;
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ id: OBJECT_ID, tables: {} });
    expect(asked).toEqual([`${OBJECT_ID} https://scene/export`]);
  });

  it("refuses everyone else, and never asks the object", async () => {
    for (const email of [null, "someone@example.test"]) {
      const { get, asked } = await setup(email);
      expect((await get(`/live/export/${OBJECT_ID}`))!.status, String(email)).toBe(404);
      expect(asked).toEqual([]);
    }
  });

  it("takes GET only and a 64-hex id", async () => {
    const { get, asked } = await setup("owner@example.test");
    expect((await get(`/live/export/${OBJECT_ID}`, "POST"))!.status).toBe(405);
    expect((await get("/live/export/xyz"))!.status).toBe(400);
    expect((await get(`/live/export/${OBJECT_ID.toUpperCase()}`))!.status).toBe(400);
    expect(asked).toEqual([]);
  });
});
