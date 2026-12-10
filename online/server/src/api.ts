// The scene API (behind the Worker's proxy, ./edge.ts says who asks):
//
//   GET    /api/scenes/me                   who I am and whether cloud scenes are on for me
//   GET    /api/scenes                      my scenes and the ones shared with me
//   POST   /api/scenes                      create {name, json?}
//   GET    /api/scenes/<id>                 the scene file (X-Kurviq-Version: its seq); ?version=<seq>: as it was then
//   PUT    /api/scenes/<id>                 save a whole scene {json, base, batch} (409 + remoteVersion if base is old)
//   PATCH  /api/scenes/<id>                 {name} rename, {linkAccess}, {trashed: false} restore
//   DELETE /api/scenes/<id>                 to the trash; ?forever=1 deletes it (owner)
//   GET    /api/scenes/<id>/history         versions (one per hour with changes)
//   GET    /api/scenes/<id>/changes?since=  what changed after a seq, by whom (agents)
//   GET    /api/scenes/<id>/files/<fileId>  an image; PUT stores one (bytes, its type as Content-Type)
//   GET    /api/scenes/<id>/live            WebSocket into the room (./live.ts)

import { isSceneName } from "../../../scenes-mcp/sceneName.mjs";

import { HttpError, json, readBody, readJson } from "./http";
import { fileKey } from "./r2";
import { BatchRefused } from "./room/core";
import { StaleBase } from "./room/room";
import { dataUrlOf, FILE_ID_RE, imageOfDataUrl, parseSceneJson, sceneJsonOf, sha256Hex, sniffMatches, IMAGE_TYPES, MAX_IMAGE_BYTES } from "./scenesJson";
import {
  addFile,
  atLeast,
  createScene,
  deleteScene,
  fileOf,
  filesOf,
  historyOf,
  opsSince,
  ownSceneByName,
  renameScene,
  restoreScene,
  roleOf,
  sceneById,
  scenesOf,
  setLinkAccess,
  stateAt,
  trashedScenesOf,
  trashScene,
  usageOf,
  userOf,
} from "./store";

import type { IncomingMessage, ServerResponse } from "node:http";

import type { Sql } from "./db";
import type { EdgeIdentity } from "./edge";
import type { BlobStore } from "./r2";
import type { Rooms } from "./room/rooms";
import type { SceneFile } from "./scenesJson";
import type { LinkAccess, Role, SceneRow, UserRow } from "./store";

export type Ctx = { sql: Sql; rooms: Rooms; blobs: BlobStore };

const MAX_SCENE_BYTES = 30 * 1024 * 1024;

const versionOf = (seq: number) => String(seq);

const parseVersion = (value: unknown): number | null => {
  if (typeof value !== "string" || !/^\d{1,15}$/.test(value)) {
    return null;
  }
  return Number(value);
};

const requireUser = async (ctx: Ctx, id: EdgeIdentity): Promise<UserRow> => {
  if (!id.user) {
    throw new HttpError(401, "Sign in to use Kurviq cloud scenes", { notConnected: true });
  }
  return userOf(ctx.sql, id.user);
};

/** a scene and my role in it; 404 when I may not even know it exists */
export const sceneFor = async (ctx: Ctx, sceneId: string, user: UserRow | null, needed: Role): Promise<{ scene: SceneRow; role: Role }> => {
  const scene = await sceneById(ctx.sql, sceneId);
  const role = scene ? await roleOf(ctx.sql, scene, user?.id ?? null) : null;
  if (!scene || !role) {
    throw new HttpError(404, "Scene not found");
  }
  if (!atLeast(role, needed)) {
    throw new HttpError(403, needed === "owner" ? "Only the scene's owner can do this" : "You can't change this scene", { readOnly: needed === "write" });
  }
  return { scene, role };
};

/** the images of a scene as the scene file carries them (data URLs) */
const inlineFiles = async (ctx: Ctx, sceneId: string): Promise<Record<string, SceneFile>> => {
  const files: Record<string, SceneFile> = {};
  for (const file of await filesOf(ctx.sql, sceneId)) {
    const bytes = await ctx.blobs.get(fileKey(file.sha256)); // NOSONAR S9382: one at a time, images can be MBs
    if (bytes) {
      files[file.file_id] = { id: file.file_id, mimeType: file.mime, dataURL: dataUrlOf(file.mime, bytes), created: 0 };
    }
  }
  return files;
};

/** store an image (once per bytes in R2) and note that the scene uses it */
export const storeImage = async (ctx: Ctx, sceneId: string, fileId: string, mime: string, bytes: Uint8Array, by: string | null) => {
  const sha256 = sha256Hex(bytes);
  if (!(await ctx.blobs.has(fileKey(sha256)))) {
    await ctx.blobs.put(fileKey(sha256), bytes, mime);
  }
  await addFile(ctx.sql, sceneId, { file_id: fileId, sha256, mime, bytes: bytes.length }, by);
};

const listed = (row: SceneRow & { role: Role; owner_email: string; owner_name: string | null }, me: UserRow) => ({
  id: row.id,
  name: row.name,
  version: versionOf(row.seq),
  updatedAt: row.updated_at.toISOString(),
  role: row.role,
  linkAccess: row.link_access,
  shared: row.owner_id !== me.id,
  owner: { email: row.owner_email, name: row.owner_name },
});

/** what one account may keep (images, scenes); checked before anything is added */
export const QUOTA = { sceneImageBytes: 50 * 1024 * 1024, userImageBytes: 1024 * 1024 * 1024, scenes: 2_000 };

const checkImageQuota = async (ctx: Ctx, scene: SceneRow, adding: number) => {
  const [row] = await ctx.sql<{ bytes: number }[]>`select bytes from scenes where id = ${scene.id}`;
  if ((row?.bytes ?? 0) + adding > QUOTA.sceneImageBytes) {
    throw new HttpError(413, `A scene can hold at most ${QUOTA.sceneImageBytes / 1024 / 1024} MB of images`);
  }
  if ((await usageOf(ctx.sql, scene.owner_id)).bytes + adding > QUOTA.userImageBytes) {
    throw new HttpError(413, "This account's images are at their limit (1 GB)");
  }
};

/** a whole scene file into the room: images first, then one batch (inside the room's queue) */
const saveWhole = async (ctx: Ctx, scene: SceneRow, user: UserRow, role: Role, text: string, batchId: string, base: string | undefined, kind: "user" | "agent" | "import" | "restore" = "user") => {
  let parsed: ReturnType<typeof parseSceneJson>;
  try {
    parsed = parseSceneJson(text);
  } catch {
    throw new HttpError(400, "This is not a scene file");
  }
  if (atLeast(role, "write")) {
    for (const file of parsed.files) {
      const image = imageOfDataUrl(file.dataURL);
      if (image && !(await fileOf(ctx.sql, scene.id, file.id))) {
        await checkImageQuota(ctx, scene, image.bytes.length); // NOSONAR S9382: one at a time (quota, memory)
        await storeImage(ctx, scene.id, file.id, image.mime, image.bytes, user.id); // NOSONAR S9382: one at a time
      }
    }
  }
  try {
    return await ctx.rooms.get(scene.id).submitWhole({ elements: parsed.elements, ...parsed.doc }, batchId, base, { by: user.id, role, email: user.email, kind });
  } catch (error) {
    if (error instanceof BatchRefused) {
      throw new HttpError(422, error.reason);
    }
    if (error instanceof StaleBase) {
      throw new HttpError(409, "The scene changed in the meantime", { remoteVersion: versionOf(error.seq) });
    }
    throw error;
  }
};

/** someone's access may have changed: the open sockets get their role again (or are closed) */
export const refreshRoles = async (ctx: Ctx, sceneId: string) => {
  const room = ctx.rooms.peek(sceneId);
  if (!room) {
    return;
  }
  const scene = await sceneById(ctx.sql, sceneId);
  const users = new Set([...room.conns.values()].flatMap((conn) => (conn.person.userId ? [conn.person.userId] : [])));
  for (const userId of users) {
    room.setRole(userId, scene && !scene.trashed_at ? await roleOf(ctx.sql, scene, userId) : null); // NOSONAR S9382: few people per scene
  }
};

/** a unique name clash from the database (two renames at once): 409 */
const nameClash = (error: unknown, name: string) => {
  if ((error as { code?: string }).code === "23505") {
    return new HttpError(409, `A scene named "${name}" already exists`, { exists: true });
  }
  return error;
};

const ROUTE = /^\/api\/scenes(?:\/([0-9a-f-]{36}))?(?:\/(history|changes|files|live))?(?:\/([\w-]{1,100}))?\/?$/;

export const handleApi = async (ctx: Ctx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
  if (url.pathname === "/api/scenes/me") {
    if (!id.user) {
      json(res, 200, { signedIn: false, enabled: false });
      return true;
    }
    const me = await userOf(ctx.sql, id.user);
    json(res, 200, { signedIn: true, enabled: true, user: { id: me.id, email: me.email, name: me.name } });
    return true;
  }
  const match = ROUTE.exec(url.pathname);
  if (!match) {
    return false;
  }
  const [, sceneId, part, fileId] = match;
  const method = req.method ?? "GET";

  if (!sceneId) {
    const me = await requireUser(ctx, id);
    if (method === "GET") {
      const rows = url.searchParams.get("trash") === "1" ? (await trashedScenesOf(ctx.sql, me.id)).map((row) => ({ ...row, role: "owner" as Role, owner_email: me.email, owner_name: me.name })) : await scenesOf(ctx.sql, me.id);
      json(res, 200, { scenes: rows.map((row) => listed(row, me)) });
      return true;
    }
    if (method === "POST") {
      const body = await readJson<{ name?: unknown; json?: unknown }>(req, MAX_SCENE_BYTES);
      if (!isSceneName(body.name)) {
        throw new HttpError(400, "Not a valid scene name");
      }
      if (await ownSceneByName(ctx.sql, me.id, body.name)) {
        throw new HttpError(409, `A scene named "${body.name}" already exists`, { exists: true });
      }
      if ((await usageOf(ctx.sql, me.id)).scenes >= QUOTA.scenes) {
        throw new HttpError(413, `An account can have at most ${QUOTA.scenes} scenes`);
      }
      let scene: SceneRow;
      try {
        scene = await createScene(ctx.sql, me.id, body.name);
      } catch (error) {
        throw nameClash(error, body.name);
      }
      let seq = 0;
      if (typeof body.json === "string") {
        try {
          seq = (await saveWhole(ctx, scene, me, "owner", body.json, `create-${scene.id}`, undefined)).seq;
        } catch (error) {
          // not made after all: no empty scene stays behind under the name
          ctx.rooms.drop(scene.id);
          await deleteScene(ctx.sql, scene.id);
          throw error;
        }
      }
      json(res, 201, { id: scene.id, name: scene.name, version: versionOf(seq) });
      return true;
    }
    throw new HttpError(405, "Not allowed");
  }

  const viewer = id.user ? await userOf(ctx.sql, id.user) : null;

  if (!part) {
    if (method === "GET") {
      const at = parseVersion(url.searchParams.get("version"));
      // older versions (content removed since) only for those who may change the scene
      const { scene } = await sceneFor(ctx, sceneId, viewer, at === null ? "read" : "write");
      const state = at === null ? await ctx.rooms.get(scene.id).current() : await stateAt(ctx.sql, scene.id, at);
      if (!state || (at !== null && at > scene.seq)) {
        throw new HttpError(404, "This version is not kept any more");
      }
      const text = sceneJsonOf(state, scene.name, await inlineFiles(ctx, scene.id));
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Kurviq-Version": versionOf(state.seq), "X-Kurviq-Name": encodeURIComponent(scene.name) });
      res.end(text);
      return true;
    }
    if (method === "PUT") {
      const me = await requireUser(ctx, id);
      const { scene, role } = await sceneFor(ctx, sceneId, me, "comment");
      const body = await readJson<{ json?: unknown; base?: unknown; batch?: unknown; kind?: unknown }>(req, MAX_SCENE_BYTES);
      if (typeof body.json !== "string" || typeof body.batch !== "string") {
        throw new HttpError(400, "json and batch are needed");
      }
      const kind = body.kind === "agent" ? "agent" : "user";
      const base = typeof body.base === "string" ? body.base : undefined;
      const result = await saveWhole(ctx, scene, me, role, body.json, body.batch, base, kind);
      json(res, 200, { version: versionOf(result.seq), changed: !!result.accepted && (result.accepted.elements.length > 0 || Object.keys(result.accepted.doc).length > 0) });
      return true;
    }
    if (method === "PATCH") {
      const me = await requireUser(ctx, id);
      const body = await readJson<{ name?: unknown; linkAccess?: unknown; trashed?: unknown }>(req);
      if (body.name !== undefined) {
        const { scene } = await sceneFor(ctx, sceneId, me, "write");
        if (!isSceneName(body.name)) {
          throw new HttpError(400, "Not a valid scene name");
        }
        const clash = await ownSceneByName(ctx.sql, scene.owner_id, body.name);
        if (clash && clash.id !== scene.id) {
          throw new HttpError(409, `A scene named "${body.name}" already exists`, { exists: true });
        }
        await renameScene(ctx.sql, scene.id, body.name).catch((error) => {
          throw nameClash(error, body.name as string);
        });
      }
      if (body.linkAccess !== undefined) {
        const { scene } = await sceneFor(ctx, sceneId, me, "owner");
        if (!["none", "read", "comment", "write"].includes(body.linkAccess as string)) {
          throw new HttpError(400, "linkAccess: none, read, comment or write");
        }
        await setLinkAccess(ctx.sql, scene.id, body.linkAccess as LinkAccess);
        await refreshRoles(ctx, scene.id);
      }
      if (body.trashed === false) {
        const { scene } = await sceneFor(ctx, sceneId, me, "owner");
        if (scene.trashed_at) {
          const clash = await ownSceneByName(ctx.sql, scene.owner_id, scene.name);
          if (clash && clash.id !== scene.id) {
            throw new HttpError(409, `A scene named "${scene.name}" already exists`, { exists: true });
          }
          await restoreScene(ctx.sql, scene.id).catch((error) => {
            throw nameClash(error, scene.name);
          });
        }
      }
      const after = await sceneById(ctx.sql, sceneId);
      json(res, 200, { id: sceneId, name: after?.name, version: versionOf(after?.seq ?? 0), linkAccess: after?.link_access });
      return true;
    }
    if (method === "DELETE") {
      const me = await requireUser(ctx, id);
      const { scene } = await sceneFor(ctx, sceneId, me, "owner");
      if (url.searchParams.get("forever") === "1") {
        ctx.rooms.drop(scene.id, "This scene was deleted");
        await deleteScene(ctx.sql, scene.id); // its images: collected a day later (./filesGc.ts)
      } else {
        await trashScene(ctx.sql, scene.id);
        ctx.rooms.drop(scene.id, "This scene was moved to the trash");
      }
      json(res, 200, { ok: true });
      return true;
    }
    throw new HttpError(405, "Not allowed");
  }

  if (part === "history" && method === "GET") {
    const { scene } = await sceneFor(ctx, sceneId, viewer, "write");
    const rows = await historyOf(ctx.sql, scene.id);
    json(res, 200, { versions: rows.map((row) => ({ version: versionOf(row.seq), at: row.at.toISOString(), author: row.by_name ?? row.by_email, agent: row.kind === "agent" })) });
    return true;
  }

  if (part === "changes" && method === "GET") {
    const { scene } = await sceneFor(ctx, sceneId, viewer, "write");
    const since = parseVersion(url.searchParams.get("since")) ?? 0;
    const ops = await opsSince(ctx.sql, scene.id, since);
    json(res, 200, {
      version: versionOf(scene.seq),
      ops: ops.map((op) => ({ version: versionOf(op.seq), kind: op.kind, by: op.by_name ?? op.by_email, at: op.at.toISOString(), elements: op.changed?.elements ?? {}, doc: op.changed?.doc ?? [] })),
    });
    return true;
  }

  if (part === "files" && fileId) {
    if (!FILE_ID_RE.test(fileId)) {
      throw new HttpError(400, "Not a file id");
    }
    if (method === "GET") {
      const { scene } = await sceneFor(ctx, sceneId, viewer, "read");
      const file = await fileOf(ctx.sql, scene.id, fileId);
      const bytes = file && (await ctx.blobs.get(fileKey(file.sha256)));
      if (!file || !bytes) {
        throw new HttpError(404, "No such image");
      }
      res.writeHead(200, {
        "Content-Type": file.mime,
        "Content-Length": String(bytes.length),
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      });
      res.end(Buffer.from(bytes));
      return true;
    }
    if (method === "PUT") {
      const me = await requireUser(ctx, id);
      const { scene } = await sceneFor(ctx, sceneId, me, "write");
      const mime = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      const bytes = new Uint8Array(await readBody(req, MAX_IMAGE_BYTES));
      if (!IMAGE_TYPES.has(mime) || !sniffMatches(mime, bytes)) {
        throw new HttpError(415, "Not an image Kurviq keeps (PNG, JPEG, WebP, GIF, SVG)");
      }
      if (!(await fileOf(ctx.sql, scene.id, fileId))) {
        await checkImageQuota(ctx, scene, bytes.length);
        await storeImage(ctx, scene.id, fileId, mime, bytes, me.id);
      }
      json(res, 200, { ok: true });
      return true;
    }
  }
  throw new HttpError(405, "Not allowed");
};
