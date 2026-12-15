// The scene API (behind the Worker's proxy, ./edge.ts says who asks):
//
//   GET    /api/scenes/me                   who I am and whether cloud scenes are on for me
//   GET    /api/scenes                      my scenes and the ones shared with me
//   POST   /api/scenes                      create {name, json?}
//   GET    /api/scenes/<id>                 the scene file (X-Kurviq-Version: its seq); ?version=<seq>: as it was then
//   PUT    /api/scenes/<id>                 save a whole scene {json, base, batch} (409 + remoteVersion if base is old)
//   PATCH  /api/scenes/<id>                 {name} rename, {trashed: false} restore (link access: ./sharing.ts)
//   DELETE /api/scenes/<id>                 to the trash (?base=<seq>: only at that version); ?forever=1 deletes it (owner)
//   GET    /api/scenes/<id>/history         versions (one per hour with changes)
//   GET    /api/scenes/<id>/changes?since=  what changed after a seq, by whom (agents); pruned: the history doesn't reach back that far
//   GET    /api/scenes/<id>/agent-version   the version an agent saved last (agents: "what did the user change since")
//   GET    /api/scenes/<id>/files/<fileId>  an image; PUT stores one (bytes, its type as Content-Type)
//   GET    /api/scenes/<id>/live            WebSocket into the room (./live.ts)
//
// A server tab (kind "server", ./serverTabSessions.ts) reaches only the routes of
// ./serverTabRoutes.ts (checked in ./main.ts) and here only the account's own
// scenes; it never accepts invitations, every write it makes is the agent's,
// its saves, renames and trashes name the version they were based on.

import { isSceneName } from "../../../scenes-mcp/sceneName.mjs";

import { isServerTab, serverTabSessionOf } from "./serverTabSessions";

import { accessOf, allowed, refusalOf } from "./access";
import { consentOf } from "./accountStore";
import { Gate, HttpError, json, oneAtATime, readBody, readJson, signalOf } from "./http";
import { restAgentOf } from "./live";
import { fileKey } from "./r2";
import { accountLimits } from "./rateLimit";
import { BatchRefused } from "./room/core";
import { RoomBusy } from "./room/queueLimits";
import { SignedOut, StaleBase } from "./room/room";
import { servedSceneFile } from "./sceneFile";
import { countStat } from "./stats";
import { FILE_ID_RE, imageOfDataUrl, parseSceneJson, saveBaseOf, sha256Hex, sniffMatches, usesFile, IMAGE_TYPES, MAX_IMAGE_BYTES } from "./scenesJson";
import {
  acceptInvites,
  addFileWithin,
  atLeast,
  changeSceneRow,
  claimFile,
  createSceneWithin,
  deleteScene,
  fileOf,
  historyOf,
  opsSince,
  ownSceneByName,
  sceneById,
  scenesOf,
  loadState,
  stateAt,
  stillSignedIn,
  TRASH_DAYS,
  trashedScenesOf,
  trashScene,
  usageOf,
  userOf,
} from "./store";

import type { IncomingMessage, ServerResponse } from "node:http";

import type { Action } from "./access";
import type { Sql } from "./db";
import type { EdgeIdentity } from "./edge";
import type { BlobStore } from "./r2";
import type { Rooms } from "./room/rooms";
import type { SceneState } from "./room/core";
import type { ParsedScene, SceneFile } from "./scenesJson";
import type { Role, SceneRow, UserRow } from "./store";

/**
 * googleApiBase: where Google's APIs are (the Drive import checks a file there, ./googleDrive.ts);
 * snapshots: the public snapshots (./publicSnapshot.ts), written again when a scene's link access or trash state changes
 */
export type Ctx = { sql: Sql; rooms: Rooms; blobs: BlobStore; googleApiBase: string; fetch?: typeof fetch; snapshots?: { refresh(sceneId: string): Promise<unknown> } };

export const MAX_SCENE_BYTES = 30 * 1024 * 1024;

/**
 * Whole scenes read or saved at once (each up to tens of MB in memory): at
 * most 4, together at most 2 full-size requests' bytes; up to 8 more wait
 * (holding nothing: a save is admitted before its body is read), any more:
 * 503 busy. Saves, scene creation with content and Drive imports (merges too)
 * take it once per request, reads once per read.
 */
export const wholeScenes = new Gate(4, 8, 2 * MAX_SCENE_BYTES);

/** a read's weight in the gate: the scene's images (inlined as base64) and its drawing */
const READ_BASE_BYTES = 8 * 1024 * 1024;
const readWeight = (scene: SceneRow) => READ_BASE_BYTES + Math.ceil(Number(scene.bytes ?? 0) * 1.4);

/** a request body's weight in the gate: its declared size (none declared: the most it may be) */
export const declaredBytes = (req: IncomingMessage, limit: number) => {
  const declared = Number(req.headers["content-length"]);
  return Number.isFinite(declared) && declared > 0 ? Math.min(declared, limit) : limit;
};

/**
 * A request carrying a whole scene: admitted by the gate before its body is
 * read (`work` reads it with readAdmitted). One that goes away while it waits
 * leaves the queue; its place is given back when `work` ends, however it ends.
 */
export const admitted = <T>(req: IncomingMessage, work: () => Promise<T>) => wholeScenes.run(work, declaredBytes(req, MAX_SCENE_BYTES), signalOf(req));

/** how long an admitted request's body may take to arrive (it holds the gate meanwhile): then 408 */
export const BODY_DEADLINE_MS = 30_000;

/** the body of a request the gate admitted (at most a whole scene, within BODY_DEADLINE_MS) */
export const readAdmitted = <T>(req: IncomingMessage) => readJson<T>(req, MAX_SCENE_BYTES, { deadlineMs: BODY_DEADLINE_MS });

const versionOf = String;

const parseVersion = (value: unknown): number | null => {
  if (typeof value !== "string" || !/^\d{1,15}$/.test(value)) {
    return null;
  }
  return Number(value);
};

/**
 * A server tab's account: the one its session was started for, as it is now
 * (never made, never updated, no invitation accepted); 401 when the session
 * or the account is gone.
 */
const serverTabUser = async (ctx: Ctx, id: EdgeIdentity): Promise<UserRow> => {
  const session = serverTabSessionOf(id.user?.sid);
  const [row] = session && session.sub === id.user?.sub ? await ctx.sql<UserRow[]>`select id, email, name, avatar from users where id = ${session.user} and deleted_at is null` : [];
  if (!row) {
    throw new HttpError(401, "The server tab's session ended", { notConnected: true });
  }
  return row;
};

export const requireUser = async (ctx: Ctx, id: EdgeIdentity): Promise<UserRow> => {
  if (!id.user) {
    throw new HttpError(401, "Sign in to use Kurviq cloud scenes", { notConnected: true });
  }
  return isServerTab(id.user) ? serverTabUser(ctx, id) : userOf(ctx.sql, id.user);
};

/**
 * After a wait for the gate, before anything that can't be undone (a read
 * served, a scene made, a save): the request's sign-in must still count,
 * read now (the account signed out everywhere or deleted meanwhile: 401).
 */
export const requireStillSignedIn = async (ctx: Ctx, id: EdgeIdentity) => {
  if (!(await stillSignedIn(ctx.sql, id))) {
    throw new HttpError(401, "You were signed out: sign in again", { notConnected: true });
  }
};

/** a scene and my role in it, if I may do `action` (./access.ts); 404 when I may not even know it exists */
export const sceneFor = async (ctx: Ctx, sceneId: string, user: UserRow | null, action: Action): Promise<{ scene: SceneRow; role: Role; entry: Role | null }> => {
  const scene = await sceneById(ctx.sql, sceneId);
  const { role, entry } = scene ? await accessOf(ctx.sql, scene, user?.id ?? null) : { role: null, entry: null };
  if (!scene || !role) {
    throw new HttpError(404, "Scene not found");
  }
  if (!allowed({ role, signedIn: !!user, link: scene.link_access, entry }, action)) {
    const refusal = refusalOf(role, action);
    throw new HttpError(refusal.status, refusal.message, refusal.readOnly ? { readOnly: true } : {});
  }
  return { scene, role, entry };
};

/** store an image (once per bytes in R2) and note that the scene uses it */
export const storeImage = async (ctx: Ctx, scene: SceneRow, fileId: string, mime: string, bytes: Uint8Array, by: string | null) => {
  const sha256 = sha256Hex(bytes);
  await claimFile(ctx.sql, sha256, bytes.length); // files-gc can't take these bytes away now (./filesGc.ts)
  if (!(await ctx.blobs.has(fileKey(sha256)))) {
    await ctx.blobs.put(fileKey(sha256), bytes, mime);
  }
  // checked again with the row written, one request of the account at a time (parallel uploads can't each see room)
  const over = await addFileWithin(ctx.sql, scene, { file_id: fileId, sha256, mime, bytes: bytes.length }, by, { sceneBytes: QUOTA.sceneImageBytes, userBytes: QUOTA.userImageBytes });
  if (over) {
    throw imageQuotaError(over);
  }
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
  // in the trash: since when, and when it is deleted for good (./retention.ts)
  ...(row.trashed_at ? { trashedAt: row.trashed_at.toISOString(), deleteAt: new Date(row.trashed_at.getTime() + TRASH_DAYS * 86_400_000).toISOString() } : {}),
});

/** what one account may keep (images, scenes); checked before anything is added (the app shows them in Settings) */
export const QUOTA = { sceneImageBytes: 50 * 1024 * 1024, userImageBytes: 1024 * 1024 * 1024, scenes: 2_000 };

/** the refusal when an account has as many scenes as it may keep (the trash counts: emptying it frees room) */
export const scenesQuotaError = () =>
  new HttpError(413, `An account can keep at most ${QUOTA.scenes.toLocaleString("en")} scenes, the trash included: delete some (and empty the trash) to make new ones`, { quota: "scenes" });

const imageQuotaError = (over: "scene" | "account") =>
  over === "scene"
    ? new HttpError(413, `A scene can hold at most ${QUOTA.sceneImageBytes / 1024 / 1024} MB of images: this image doesn't fit any more (put it in another scene)`, { quota: "sceneImages" })
    : new HttpError(413, "The images of your scenes use all the space an account has (1 GB): remove images or scenes to add new ones", { quota: "accountImages" });

/** before the bytes are stored: refused early when it can't fit (storeImage checks again, atomically) */
export const checkImageQuota = async (ctx: Ctx, scene: SceneRow, adding: number) => {
  const [row] = await ctx.sql<{ bytes: number }[]>`select bytes from scenes where id = ${scene.id}`;
  if ((row?.bytes ?? 0) + adding > QUOTA.sceneImageBytes) {
    throw imageQuotaError("scene");
  }
  if ((await usageOf(ctx.sql, scene.owner_id)).bytes + adding > QUOTA.userImageBytes) {
    throw imageQuotaError("account");
  }
};

/** where a whole scene file goes; signedInAt, sid: the request's sign-in and session (EdgeUser): ended before the queued save commits (signed out everywhere, or on that device), it is refused */
type SaveTarget = { scene: SceneRow; user: UserRow; role: Role; signedInAt: number; sid?: string };
/** scene: the file parsed (once); bytes: its size as text (the room's write budget) */
type SaveContent = { scene: ParsedScene; bytes: number; batchId: string; base: string | undefined; kind: "user" | "agent" | "import" | "restore" };

/** a scene file's parts (400 when it isn't one) */
export const parsedScene = (text: string) => {
  try {
    return parseSceneJson(text);
  } catch {
    throw new HttpError(400, "This is not a scene file");
  }
};

/** the images of a scene file the scene doesn't have yet: checked against the quotas, stored */
export const storeSceneImages = async (ctx: Ctx, scene: SceneRow, user: UserRow, files: SceneFile[]) => {
  for (const file of files) {
    const image = imageOfDataUrl(file.dataURL);
    if (image && !(await fileOf(ctx.sql, scene.id, file.id))) { // NOSONAR S9382: one image at a time (quota, memory)
      await checkImageQuota(ctx, scene, image.bytes.length); // NOSONAR S9382: one at a time (quota, memory)
      await storeImage(ctx, scene, file.id, image.mime, image.bytes, user.id); // NOSONAR S9382: one at a time
    }
  }
};

/** a room's refusal (422), a stale base (409) or a full queue (503, try again) as the HTTP error it is */
export const submitError = (error: unknown) => {
  if (error instanceof RoomBusy) {
    return new HttpError(503, "Kurviq is busy right now: try again in a moment", { busy: true });
  }
  if (error instanceof BatchRefused) {
    return new HttpError(422, error.reason);
  }
  if (error instanceof SignedOut) {
    return new HttpError(401, "You were signed out: sign in again", { notConnected: true });
  }
  if (error instanceof StaleBase) {
    return new HttpError(409, "The scene changed in the meantime", { remoteVersion: versionOf(error.seq) });
  }
  return error;
};

/** a whole scene file into the room (the caller holds the gate: admitted) */
export const saveWhole = async (ctx: Ctx, { scene, user, role, signedInAt, sid }: SaveTarget, { scene: parsed, bytes, batchId, base, kind }: SaveContent) => {
  if (atLeast(role, "write")) {
    await storeSceneImages(ctx, scene, user, parsed.files);
  }
  try {
    // an agent's save: the room's tabs show the agent (cursor, highlight), as for its live edits
    const agent = kind === "agent" ? restAgentOf(user) : {};
    return await ctx.rooms.get(scene.id).submitWhole({ elements: parsed.elements, ...parsed.doc }, batchId, base, { by: user.id, role, email: user.email, kind, signedInAt, ...(sid ? { sid } : {}), ...agent }, bytes);
  } catch (error) {
    throw submitError(error);
  }
};

/** a scene's role refreshes one at a time: an older one (read before a downgrade) can't set its roles after a newer one */
const oneRefresh = oneAtATime();

/** someone's access may have changed: the open sockets get their role again (or are closed) */
export const refreshRoles = (ctx: Ctx, sceneId: string) => oneRefresh(sceneId, () => refreshRolesNow(ctx, sceneId));

const refreshRolesNow = async (ctx: Ctx, sceneId: string) => {
  const room = ctx.rooms.peek(sceneId);
  if (!room) {
    return;
  }
  const scene = await sceneById(ctx.sql, sceneId);
  // tabs in the room and tabs joining it; a socket that hasn't said hello yet reads its access when it does (./room/room.ts join)
  for (const userId of room.userIds()) {
    const { role, entry } = scene && !scene.trashed_at ? await accessOf(ctx.sql, scene, userId) : { role: null, entry: null }; // NOSONAR S9382: few people per scene
    room.setRole(userId, role, entry);
  }
};

/** a unique name clash from the database (two renames at once): 409 */
export const nameClash = (error: unknown, name: string) => {
  if ((error as { code?: string }).code === "23505") {
    return new HttpError(409, `A scene named "${name}" already exists`, { exists: true });
  }
  return error;
};

const ROUTE = /^\/api\/scenes(?:\/([0-9a-f-]{36}))?(?:\/(history|changes|files|live|agent-version))?(?:\/([\w-]{1,100}))?\/?$/;

/** one request to the scene API, its parts taken apart */
type Call = { ctx: Ctx; id: EdgeIdentity; req: IncomingMessage; res: ServerResponse; url: URL; method: string; sceneId: string; fileId: string | undefined };

const viewerOf = async ({ ctx, id }: Call) => (id.user ? requireUser(ctx, id) : null);

/** a server tab works only on the account's own scenes: anyone else's is not there for it (404) */
const ownedForServerTab = (call: Pick<Call, "id">, scene: SceneRow, user: UserRow | null) => {
  if (isServerTab(call.id.user) && scene.owner_id !== user?.id) {
    throw new HttpError(404, "Scene not found");
  }
};

/** sceneFor of a request (a server tab: only its account's own scenes) */
const sceneOfCall = async (call: Pick<Call, "ctx" | "id" | "sceneId">, user: UserRow | null, action: Action) => {
  const found = await sceneFor(call.ctx, call.sceneId, user, action);
  ownedForServerTab(call, found.scene, user);
  return found;
};

/** the kind of a write: a server tab's are the agent's, whatever it says */
const kindOfCall = (id: EdgeIdentity, value: unknown) => (isServerTab(id.user) ? "agent" : kindOf(value));

/** an agent's whole save names its batch (the tools' request id): the same edit sent again lands once */
export const AGENT_BATCH_HEADER = "x-kurviq-batch";
const AGENT_BATCH_RE = /^agent:[A-Za-z0-9._:-]{1,64}$/;

/** the batch id of a save: the agent's header (kind agent only), else the body's */
export const batchOfSave = (req: IncomingMessage, kind: string, bodyBatch: string) => {
  const header = req.headers[AGENT_BATCH_HEADER];
  const value = Array.isArray(header) ? header[0] : header;
  return kind === "agent" && value && AGENT_BATCH_RE.test(value) ? value : bodyBatch;
};

/** the ?base=<seq> of a rename or trash: null when not given; 400 when not a version */
const baseOfQuery = (url: URL) => {
  const asked = url.searchParams.get("base");
  const base = parseVersion(asked);
  if (asked !== null && base === null) {
    throw new HttpError(400, "base must be a version");
  }
  return base;
};

const sameNameError = (name: string) => new HttpError(409, `A scene named "${name}" already exists`, { exists: true });

const sendMe = async (ctx: Ctx, id: EdgeIdentity, res: ServerResponse) => {
  if (!id.user) {
    json(res, 200, { signedIn: false, enabled: false });
    return;
  }
  const me = await requireUser(ctx, id);
  // consented: the account agreed to the cloud's privacy terms (the launch banner, ./account.ts); until then the app keeps it in Drive
  const consent = await consentOf(ctx.sql, me.id);
  json(res, 200, { signedIn: true, enabled: true, consented: !!consent, user: { id: me.id, email: me.email, name: me.name }, ...(isServerTab(id.user) ? { serverTab: true } : {}) });
};

/** GET /api/scenes (?trash=1) */
const listScenes = async ({ ctx, id, res, url }: Call) => {
  const me = await requireUser(ctx, id);
  if (isServerTab(id.user)) {
    // a server tab: the account's own scenes only (not the trash), and nothing is accepted on the person's behalf
    const own = (await scenesOf(ctx.sql, me.id)).filter((row) => row.owner_id === me.id);
    json(res, 200, { scenes: own.map((row) => listed(row, me)) });
    return;
  }
  const rows =
    url.searchParams.get("trash") === "1"
      ? (await trashedScenesOf(ctx.sql, me.id)).map((row) => ({ ...row, role: "owner" as Role, owner_email: me.email, owner_name: me.name }))
      : await scenesOf(ctx.sql, me.id);
  await acceptInvites(ctx.sql, me.id); // the person's own sign-in has seen what was shared with them
  json(res, 200, { scenes: rows.map((row) => listed(row, me)) });
};

/** POST /api/scenes {name, json?, kind?} */
const createSceneRoute = async ({ ctx, id, req, res }: Call) => {
  const me = await requireUser(ctx, id);
  accountLimits.check("create", me.id, "createDay");
  await admitted(req, () => createSceneNow(ctx, id, me, req, res));
};

/** the request's sign-in time (none: 0, older than any "sign out everywhere") */
export const signedInAtOf = (id: EdgeIdentity) => id.user?.signedInAt ?? 0;

/** the request's sign-in as a queued save carries it: its time and its session (SERVER_STATE on) */
export const signInOf = (id: EdgeIdentity) => ({ signedInAt: signedInAtOf(id), ...(id.user?.sid ? { sid: id.user.sid } : {}) });

const createSceneNow = async (ctx: Ctx, id: EdgeIdentity, me: UserRow, req: IncomingMessage, res: ServerResponse) => {
  const signIn = signInOf(id);
  const body = await readAdmitted<{ name?: unknown; json?: unknown; kind?: unknown }>(req);
  if (!isSceneName(body.name)) {
    throw new HttpError(400, "Not a valid scene name");
  }
  if (await ownSceneByName(ctx.sql, me.id, body.name)) {
    throw sameNameError(body.name);
  }
  await requireStillSignedIn(ctx, id);
  let scene: SceneRow | null;
  try {
    // the count and the new row in one step per account (parallel requests can't each see room for one more)
    scene = await createSceneWithin(ctx.sql, me.id, body.name, QUOTA.scenes);
  } catch (error) {
    throw nameClash(error, body.name);
  }
  if (!scene) {
    throw scenesQuotaError();
  }
  countStat("scenes_created");
  let seq = 0;
  if (typeof body.json === "string") {
    try {
      const content = { scene: parsedScene(body.json), bytes: body.json.length, batchId: `create-${scene.id}`, base: undefined, kind: kindOfCall(id, body.kind) };
      seq = (await saveWhole(ctx, { scene, user: me, role: "owner", ...signIn }, content)).seq;
    } catch (error) {
      // not made after all: no empty scene stays behind under the name
      ctx.rooms.drop(scene.id);
      await deleteScene(ctx.sql, scene.id);
      throw error;
    }
  }
  json(res, 201, { id: scene.id, name: scene.name, version: versionOf(seq) });
};

const kindOf = (value: unknown): "user" | "agent" => (value === "agent" ? "agent" : "user");

/** the state a read serves: the newest (the open room's, no room is made for a read; else as stored), or `at` from the history */
const stateToServe = async (ctx: Ctx, scene: SceneRow, at: number | null): Promise<SceneState> => {
  if (at === null) {
    return currentState(ctx, scene.id);
  }
  const state = at > scene.seq ? null : await stateAt(ctx.sql, scene.id, at);
  if (!state) {
    throw new HttpError(404, "This version is not kept any more");
  }
  return state;
};

/** the scene now: the open room's, else as stored (no room is made for it) */
const currentState = (ctx: Ctx, sceneId: string): Promise<SceneState> => {
  const room = ctx.rooms.peek(sceneId);
  return room ? room.current() : loadState(ctx.sql, sceneId);
};

/** GET /api/scenes/<id> (?version=<seq>) */
const readScene = async (call: Call) => {
  const { ctx, res, url } = call;
  const asked = url.searchParams.get("version");
  const at = parseVersion(asked);
  if (asked !== null && at === null) {
    throw new HttpError(404, "No such version");
  }
  // older versions (content removed since) only for those who may change the scene
  const action: Action = at === null ? "scene.read" : "scene.readVersion";
  const viewer = await viewerOf(call);
  const { scene: asKnown } = await sceneOfCall(call, viewer, action);
  const rendered = await wholeScenes.run(async () => {
    // access again once admitted (a wait in the queue): never content made after the reader was removed or signed out
    await requireStillSignedIn(ctx, call.id);
    const { scene } = await sceneOfCall(call, viewer, action);
    const state = await stateToServe(ctx, scene, at);
    return { scene, state, file: await servedSceneFile(ctx, scene.id, state, scene.name) };
  }, readWeight(asKnown), signalOf(call.req));
  const { scene, state } = rendered;
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Kurviq-Version": versionOf(state.seq), "X-Kurviq-Name": encodeURIComponent(scene.name) });
  res.end(rendered.file);
};

/** PUT /api/scenes/<id> {json, batch, base?, kind?} */
const saveScene = async (call: Call) => {
  const { ctx, id, req, res } = call;
  const me = await requireUser(ctx, id);
  const { scene, role } = await sceneOfCall(call, me, "scene.save");
  // the body is read once admitted (a save waiting its turn holds nothing); the room checks the role again at the commit
  const result = await admitted(req, async () => {
    const body = await readAdmitted<{ json?: unknown; base?: unknown; batch?: unknown; kind?: unknown }>(req);
    if (typeof body.json !== "string" || typeof body.batch !== "string") {
      throw new HttpError(400, "json and batch are needed");
    }
    const base = saveBaseOf(body.base);
    if (base === null || (base === undefined && isServerTab(id.user))) {
      throw new HttpError(400, "base must be a version");
    }
    await requireStillSignedIn(ctx, id);
    const kind = kindOfCall(id, body.kind);
    return saveWhole(ctx, { scene, user: me, role, ...signInOf(id) }, { scene: parsedScene(body.json), bytes: body.json.length, batchId: batchOfSave(req, kind, body.batch), base, kind });
  });
  const changed = !!result.accepted && (result.accepted.elements.length > 0 || Object.keys(result.accepted.doc).length > 0);
  // drawingIgnored: taken as comments only, its drawing differs (the tab keeps it); duplicate: stored before under this batch id
  json(res, 200, { version: versionOf(result.seq), changed, ...(result.drawingIgnored ? { drawingIgnored: true } : {}), ...(result.duplicate ? { duplicate: true } : {}) });
};

/** a PATCH's changes, checked: a new name and/or a restore from the trash (link access: PATCH …/sharing) */
export const sceneChangesOf = (body: Record<string, unknown>) => {
  const unknown = Object.keys(body).filter((key) => key !== "name" && key !== "trashed");
  if (unknown.length) {
    throw new HttpError(400, `Not something a scene's PATCH changes: ${unknown.join(", ").slice(0, 100)} (link access: PATCH /api/scenes/<id>/sharing)`);
  }
  if (body.trashed !== undefined && body.trashed !== false) {
    throw new HttpError(400, "trashed: false (restore); to the trash: DELETE");
  }
  const rename = body.name !== undefined;
  if (!rename && body.trashed === undefined) {
    throw new HttpError(400, "Nothing to change: name, or trashed: false");
  }
  if (rename && !isSceneName(body.name)) {
    throw new HttpError(400, "Not a valid scene name");
  }
  return { name: rename ? (body.name as string) : null, restore: body.trashed === false };
};

/** PATCH /api/scenes/<id> {name} | {trashed: false}: every change allowed before any is made, all of it made in one statement */
const changeScene = async (call: Call) => {
  const { ctx, id, req, res, sceneId } = call;
  const me = await requireUser(ctx, id);
  const body = await readJson<Record<string, unknown>>(req);
  const change = sceneChangesOf(body && typeof body === "object" && !Array.isArray(body) ? body : {});
  const base = baseOfQuery(call.url);
  if (isServerTab(id.user) && (change.restore || change.name === null || base === null)) {
    throw new HttpError(403, "A server tab only renames, at a known version (?base=)");
  }
  const actions = [change.name === null ? null : "scene.rename", change.restore ? "scene.restore" : null].filter((action): action is Action => action !== null);
  let scene!: SceneRow;
  for (const action of actions) {
    scene = (await sceneOfCall(call, me, action)).scene; // NOSONAR S9382: at most two checks, both before any change
  }
  if (base !== null && scene.seq !== base) {
    throw new HttpError(409, "The scene changed in the meantime", { remoteVersion: versionOf(scene.seq) });
  }
  // a restore of a scene not in the trash: nothing to do (a retried restore)
  const restore = change.restore && !!scene.trashed_at;
  const name = change.name ?? scene.name;
  if (change.name !== null || restore) {
    const clash = await ownSceneByName(ctx.sql, scene.owner_id, name);
    if (clash && clash.id !== sceneId) {
      throw sameNameError(name);
    }
    await changeSceneRow(ctx.sql, sceneId, { name: change.name, restore }).catch((error) => {
      throw nameClash(error, name);
    });
  }
  if (restore) {
    await ctx.snapshots?.refresh(sceneId);
  }
  const after = await sceneById(ctx.sql, sceneId);
  json(res, 200, { id: sceneId, name: after?.name, version: versionOf(after?.seq ?? 0), linkAccess: after?.link_access });
};

/** DELETE /api/scenes/<id> (?forever=1, ?base=<seq>: only if the scene is still at that version) */
const removeScene = async (call: Call) => {
  const { ctx, id, res, url } = call;
  const me = await requireUser(ctx, id);
  const forever = url.searchParams.get("forever") === "1";
  const base = baseOfQuery(url);
  if (isServerTab(id.user) && (forever || base === null)) {
    throw new HttpError(403, "A server tab only moves scenes to the trash, at a known version (?base=)");
  }
  const { scene } = await sceneOfCall(call, me, forever ? "scene.delete" : "scene.trash");
  if (forever) {
    ctx.rooms.drop(scene.id, "This scene was deleted");
    await deleteScene(ctx.sql, scene.id); // its images: collected a day later (./filesGc.ts)
  } else {
    if (!(await trashScene(ctx.sql, scene.id, base))) {
      throw new HttpError(409, "The scene changed in the meantime", { remoteVersion: versionOf(scene.seq) });
    }
    ctx.rooms.drop(scene.id, "This scene was moved to the trash");
  }
  await ctx.snapshots?.refresh(scene.id); // no public snapshot of a trashed or deleted scene
  json(res, 200, { ok: true });
};

/** GET /api/scenes/<id>/history */
const sceneHistory = async (call: Call) => {
  const { scene } = await sceneOfCall(call, await viewerOf(call), "scene.history");
  const rows = await historyOf(call.ctx.sql, scene.id);
  json(call.res, 200, { versions: rows.map((row) => ({ version: versionOf(row.seq), at: row.at.toISOString(), author: row.by_name ?? row.by_email, agent: row.kind === "agent" })) });
};

/** GET /api/scenes/<id>/agent-version */
const agentVersion = async (call: Call) => {
  const { scene } = await sceneOfCall(call, await viewerOf(call), "scene.agentVersion");
  const [row] = await call.ctx.sql<{ seq: number; at: Date }[]>`select seq, at from ops where scene_id = ${scene.id} and kind = 'agent' order by seq desc limit 1`;
  json(call.res, 200, { version: row ? { version: versionOf(row.seq), at: row.at.toISOString() } : null });
};

/** GET /api/scenes/<id>/changes?since=<seq> */
const sceneChanges = async (call: Call) => {
  const { scene } = await sceneOfCall(call, await viewerOf(call), "scene.changes");
  const since = parseVersion(call.url.searchParams.get("since")) ?? 0;
  const ops = await opsSince(call.ctx.sql, scene.id, since);
  json(call.res, 200, {
    version: versionOf(scene.seq),
    // the history doesn't reach back to `since` any more (retention): the changes before the first listed are not known
    pruned: since < scene.seq && ops[0]?.seq !== since + 1,
    ops: ops.map((op) => ({ version: versionOf(op.seq), kind: op.kind, by: op.by_name ?? op.by_email, at: op.at.toISOString(), elements: op.changed?.elements ?? {}, doc: op.changed?.doc ?? [] })),
  });
};

/** GET /api/scenes/<id>/files/<fileId> */
const readImage = async (call: Call, fileId: string) => {
  const { scene, role } = await sceneOfCall(call, await viewerOf(call), "image.read");
  // without the history (Read-only, Comment only): only images the scene shows now
  if (!atLeast(role, "write") && !usesFile(await currentState(call.ctx, scene.id), fileId)) {
    throw new HttpError(404, "No such image");
  }
  const file = await fileOf(call.ctx.sql, scene.id, fileId);
  const bytes = file && (await call.ctx.blobs.get(fileKey(file.sha256)));
  if (!file || !bytes) {
    throw new HttpError(404, "No such image");
  }
  call.res.writeHead(200, {
    "Content-Type": file.mime,
    "Content-Length": String(bytes.length),
    "Cache-Control": "private, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  });
  call.res.end(Buffer.from(bytes));
};

/** PUT /api/scenes/<id>/files/<fileId> (the bytes, their type as Content-Type) */
const storeImageRoute = async (call: Call, fileId: string) => {
  const { ctx, id, req, res } = call;
  const me = await requireUser(ctx, id);
  const { scene } = await sceneOfCall(call, me, "image.write");
  const mime = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  const bytes = new Uint8Array(await readBody(req, MAX_IMAGE_BYTES));
  if (!IMAGE_TYPES.has(mime) || !sniffMatches(mime, bytes)) {
    throw new HttpError(415, "Not an image Kurviq keeps (PNG, JPEG, WebP, GIF, SVG)");
  }
  if (!(await fileOf(ctx.sql, scene.id, fileId))) {
    await checkImageQuota(ctx, scene, bytes.length);
    await storeImage(ctx, scene, fileId, mime, bytes, me.id);
  }
  json(res, 200, { ok: true });
};

const imageRoute = (call: Call) => {
  const fileId = call.fileId ?? "";
  if (!FILE_ID_RE.test(fileId)) {
    throw new HttpError(400, "Not a file id");
  }
  if (call.method === "GET") {
    return readImage(call, fileId);
  }
  if (call.method === "PUT") {
    return storeImageRoute(call, fileId);
  }
  return null;
};

/** the handler of a route: by the part after the scene id ("" = the scene itself, "list" = no scene id) and the method */
const HANDLERS: Record<string, Partial<Record<string, (call: Call) => Promise<void>>>> = {
  list: { GET: listScenes, POST: createSceneRoute },
  "": { GET: readScene, PUT: saveScene, PATCH: changeScene, DELETE: removeScene },
  history: { GET: sceneHistory },
  "agent-version": { GET: agentVersion },
  changes: { GET: sceneChanges },
};

export const handleApi = async (ctx: Ctx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
  if (url.pathname === "/api/scenes/me") {
    await sendMe(ctx, id, res);
    return true;
  }
  const match = ROUTE.exec(url.pathname);
  if (!match) {
    return false;
  }
  const [, sceneId, part, fileId] = match;
  const call: Call = { ctx, id, req, res, url, method: req.method ?? "GET", sceneId: sceneId ?? "", fileId };
  if (sceneId && part === "files" && fileId) {
    const served = imageRoute(call);
    if (served) {
      await served;
      return true;
    }
    throw new HttpError(405, "Not allowed");
  }
  const routeKey = sceneId ? (part ?? "") : "list";
  const handler = HANDLERS[routeKey]?.[call.method];
  if (!handler || (!sceneId && part)) {
    throw new HttpError(405, "Not allowed");
  }
  await handler(call);
  return true;
};
