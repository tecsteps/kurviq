// The retired live sync's scene objects (one per Drive file, retired
// 2026-11-13; docs/relay/CONCEPT.md "Retiring live sync"). The class stays
// only so its storage is kept until Fabian decides: deleting it (a wrangler
// `deleted_classes` migration) wipes what its objects still hold. It runs
// no live sync code and writes nothing: every request is answered 410,
// except the read-only export below.
//
//   GET /live/export/<object id>   the stored tables and keys of one object, as JSON;
//                                  only for the accounts in CLOUD_OWNERS, signed in
//
// Object ids (64 hex) come from Cloudflare's API (the namespace's objects
// with hasStoredData). Its content was encrypted with keys kept in Drive:
// the dump shows what is there, not the scene.

import { DurableObject } from "cloudflare:workers";

import { cookieSession, revokedEverywhere } from "./auth";
import type { AuthEnv } from "./auth";

export type SceneExportEnv = AuthEnv & { SCENE?: DurableObjectNamespace; CLOUD_OWNERS?: string };

const EXPORT_PATH = /^\/live\/export\/([^/]+)\/?$/;
const OBJECT_ID_RE = /^[0-9a-f]{64}$/;
/** enough for the objects left (60 KB in all); a count tells when rows were left out */
const ROWS_PER_TABLE = 5_000;
const KV_KEYS = 1_000;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });

/** a stored value as JSON can show it (bytes as base64) */
const shown = (value: unknown): unknown => {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    let binary = "";
    for (const byte of bytes) {
      binary += String.fromCodePoint(byte);
    }
    return { base64: btoa(binary) };
  }
  return value;
};

const shownRow = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, shown(value)]));

export class SceneRoom extends DurableObject<AuthEnv> {
  async fetch(request: Request): Promise<Response> {
    if (request.method === "GET" && new URL(request.url).pathname === "/export") {
      return json(200, await this.dump());
    }
    return json(410, { error: "Live sync was retired: this scene saves through Google Drive now", code: "retired" });
  }

  /** a socket of an old tab (hibernated before the retirement): closed */
  webSocketMessage(ws: WebSocket) {
    ws.close(4000, "retired");
  }

  /** an alarm set before the retirement: nothing runs (resolves at once) */
  alarm(): Promise<void> {
    return Promise.resolve();
  }

  /** what the object holds, read only (no table is created, nothing deleted) */
  private async dump() {
    const sql = this.ctx.storage.sql;
    const names = sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name")
      .toArray()
      .map((row) => String(row.name));
    const tables: Record<string, { count: number; rows: unknown[] }> = {};
    for (const name of names) {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      const count = Number(sql.exec(`SELECT COUNT(*) AS n FROM ${quoted}`).toArray()[0]?.n ?? 0);
      const rows = sql.exec(`SELECT * FROM ${quoted} LIMIT ?`, ROWS_PER_TABLE).toArray().map((row) => shownRow(row as Record<string, unknown>));
      tables[name] = { count, rows };
    }
    const kv = await this.ctx.storage.list({ limit: KV_KEYS });
    return {
      id: this.ctx.id.toString(),
      tables,
      kv: Object.fromEntries([...kv].map(([key, value]) => [key, shown(value)])),
      alarm: await this.ctx.storage.getAlarm(),
    };
  }
}

/** whether the signed-in account is one of CLOUD_OWNERS ("unknown": the sign-in can't be checked now) */
const ownerOf = async (request: Request, env: SceneExportEnv): Promise<"owner" | "no" | "unknown"> => {
  const session = await cookieSession(request, env).catch(() => "unknown" as const);
  if (session === "unknown") {
    return session;
  }
  const email = session?.user?.email?.trim().toLowerCase();
  if (!session?.sub || !email) {
    return "no";
  }
  const revoked = await revokedEverywhere(env, session);
  if (revoked === "unknown") {
    return revoked;
  }
  const owners = (env.CLOUD_OWNERS ?? "").split(",").map((owner) => owner.trim().toLowerCase());
  return !revoked && owners.includes(email) ? "owner" : "no";
};

/** GET /live/export/<object id>; null: not this route */
export const handleSceneExport = async (request: Request, env: SceneExportEnv): Promise<Response | null> => {
  const match = EXPORT_PATH.exec(new URL(request.url).pathname);
  if (!match) {
    return null;
  }
  if (request.method !== "GET") {
    return json(405, { error: "GET only" });
  }
  const owner = await ownerOf(request, env);
  if (owner === "unknown") {
    return json(503, { error: "The sign-in can't be checked right now: try again in a moment" });
  }
  if (owner !== "owner") {
    return json(404, { error: "Not found" });
  }
  if (!env.SCENE || !OBJECT_ID_RE.test(match[1])) {
    return json(400, { error: "Not an object id (64 hex characters)" });
  }
  let id: DurableObjectId;
  try {
    id = env.SCENE.idFromString(match[1]);
  } catch {
    return json(400, { error: "Not an object id of this namespace" });
  }
  const res = await env.SCENE.get(id).fetch("https://scene/export");
  return json(res.status, await res.json());
};
