// The Drive import (phase 2, D9): the browser lists and reads the user's
// .excalidraw files in Google Drive (the tab holds the Drive token, the
// server none) and sends each one here; the rules are in ./importRules.ts.
//
//   POST /api/scenes/import   {driveFileId, name, md5, json, copy?} + header X-Google-Token (the user's access token)
//        → {status: "imported" | "merged" | "unchanged" | "copied", id, name, version, dropped}
//          (dropped: entries of the file left out, not valid elements; also in the report)
//          409 {notOwner: true, owner}: someone else owns the file ("Make my own copy": copy)
//   GET  /api/scenes/imports  the user's last 200 imports (the report) and the Drive files imported as scenes
//
// Who owns the file and its current md5 come from Google, asked with the
// user's token (./googleDrive.ts), never from the browser's word.
//
// Each call writes a row into `imports` (done / skipped / failed). Drive files
// are never written. Before a merge no extra History point is taken: the op
// log keeps every version, so the scene as it was before the merge is the
// version just before it (History, ?version=<seq>), for 30 days. A merge
// compares the file with Drive's elements as last imported (drive_state.base),
// not with the cloud's history.

import { freeName } from "../../../scenes-mcp/sceneName.mjs";

import { admitted, readAdmitted, requireStillSignedIn, signInOf, nameClash, QUOTA, requireUser, saveWhole, scenesQuotaError, storeSceneImages, submitError } from "./api";
import { askGoogle, checkedOwnership, googleTokenOf } from "./googleDrive";
import { HttpError, json } from "./http";
import { sceneParts, sha256Hex } from "./scenesJson";
import { countStat } from "./stats";
import { changedIds, driveStateOf, IMPORT_DETAIL, importAction, keptIds, mergeChanges, mergeDocOf, sceneNameOfFile, splitDriveEntries, withKept } from "./importRules";
import { createSceneWithin, deleteScene, nameKey, sceneById } from "./store";

import type { IncomingMessage, ServerResponse } from "node:http";

import type { Ctx } from "./api";
import type { EdgeIdentity } from "./edge";
import type { DriveState, ImportRecord } from "./importRules";
import type { El } from "./room/core";
import type { ParsedScene } from "./scenesJson";
import type { SceneRow, UserRow } from "./store";

/** the merge batch's id: the same file version merged twice is seen as one batch */
const importBatchId = (driveFileId: string, md5: string, seq: number) => {
  const key = [driveFileId, md5, String(seq)].join(":");
  return "import:" + sha256Hex(new TextEncoder().encode(key)).slice(0, 40);
};

const DRIVE_ID_RE = /^[\w-]{10,200}$/;
const MD5_RE = /^[0-9a-f]{32}$/i;

type ImportBody = { driveFileId: string; name: string; md5: string; json: string; copy: boolean };

/** what Google says: the user owns the file, and who does */
type Ownership = { owner: boolean; ownerEmail: string | null };

/** dropped: entries of the file left out, not valid elements */
type Outcome = { status: "imported" | "merged" | "unchanged" | "copied"; id: string; name: string; version: string; dropped?: number };

/** the importing account and its request's sign-in (a save queued past "sign out everywhere" is refused) */
type Importer = UserRow & { signedInAt: number; sid?: string };

/**
 * The Drive file, parsed once: the scene without the entries that are not
 * valid elements (`dropped`: how many; `kept`: the ids among them, which a
 * merge leaves as they are; `unidentified`: some name no element, so that
 * merge takes nothing as removed), its size as text.
 */
type DriveFile = { scene: ParsedScene; bytes: number; dropped: number; kept: ReadonlySet<string>; unidentified: boolean };

/** the file's text as a scene (400 when it isn't one) */
export const driveFileOf = (text: string): DriveFile => {
  let scene: ParsedScene;
  try {
    scene = sceneParts(JSON.parse(text));
  } catch {
    throw new HttpError(400, "This is not a scene file");
  }
  const { elements, dropped, kept, unidentified } = splitDriveEntries(scene.elements);
  return { scene: { ...scene, elements }, bytes: text.length, dropped, kept, unidentified };
};

/** the request's fields, checked */
const importBody = (body: Record<string, unknown>): ImportBody => {
  const { driveFileId, md5, json: text } = body;
  if (typeof driveFileId !== "string" || !DRIVE_ID_RE.test(driveFileId)) {
    throw new HttpError(400, "driveFileId: a Google Drive file id");
  }
  if (typeof md5 !== "string" || !MD5_RE.test(md5)) {
    throw new HttpError(400, "md5: the file's MD5 checksum in Google Drive");
  }
  if (typeof text !== "string") {
    throw new HttpError(400, "json: the scene file");
  }
  return {
    driveFileId,
    md5: md5.toLowerCase(),
    json: text,
    name: sceneNameOfFile(body.name).slice(0, 200),
    copy: body.copy === true,
  };
};

const recordOf = async (ctx: Ctx, driveFileId: string): Promise<ImportRecord | null> => {
  const [row] = await ctx.sql<ImportRecord[]>`
    select user_id, scene_id, pushed_md5, pushed_seq, drive_state from drive_files where drive_file_id = ${driveFileId} and role = 'import'`;
  return row ?? null;
};

const logImport = async (ctx: Ctx, me: UserRow, body: Pick<ImportBody, "driveFileId" | "name"> & { dropped: number }, row: { sceneId: string | null; status: "done" | "skipped" | "failed"; detail: string }) => {
  await ctx.sql`
    insert into imports (user_id, drive_file_id, name, scene_id, status, detail, dropped)
    values (${me.id}, ${body.driveFileId}, ${body.name || "Untitled"}, ${row.sceneId}, ${row.status}, ${row.detail.slice(0, 500)}, ${body.dropped})`;
};

/** the user's own scene names (not in the trash), by their unique key */
const takenNames = async (ctx: Ctx, userId: string) => {
  const rows = await ctx.sql<{ name_key: string }[]>`select name_key from scenes where owner_id = ${userId} and trashed_at is null`;
  const keys = new Set(rows.map((row) => row.name_key));
  return (name: string) => keys.has(nameKey(name));
};

/** the scene's elements' versions now (after a commit), by id */
const versionsNow = async (ctx: Ctx, sceneId: string) => {
  const state = await ctx.rooms.get(sceneId).current();
  return (id: string) => state.elements.get(id)?.version;
};

/** a new scene from the file (the import, or a copy), under a free name */
const createFromFile = async (ctx: Ctx, me: Importer, body: ImportBody, file: DriveFile): Promise<{ scene: SceneRow; seq: number }> => {
  const name = freeName(body.name, await takenNames(ctx, me.id));
  const scene = await createSceneWithin(ctx.sql, me.id, name, QUOTA.scenes).catch((error) => {
    throw nameClash(error, name);
  });
  if (!scene) {
    throw scenesQuotaError();
  }
  try {
    const { seq } = await saveWhole(ctx, { scene, user: me, role: "owner", signedInAt: me.signedInAt, sid: me.sid }, { scene: file.scene, bytes: file.bytes, batchId: `import-${scene.id}`, base: undefined, kind: "import" });
    return { scene, seq };
  } catch (error) {
    // not made after all: no empty scene stays behind under the name
    ctx.rooms.drop(scene.id);
    await deleteScene(ctx.sql, scene.id);
    throw error;
  }
};

/** the Drive owner's first import of the file (or again, after its scene was deleted for good) */
const importNew = async (ctx: Ctx, me: Importer, body: ImportBody, file: DriveFile): Promise<Outcome> => {
  const { scene, seq } = await createFromFile(ctx, me, body, file);
  const state = driveStateOf(file.scene.elements, file.scene.doc.appState, await versionsNow(ctx, scene.id));
  try {
    await ctx.sql`delete from drive_files where drive_file_id = ${body.driveFileId} and role = 'import' and user_id = ${me.id}`;
    await ctx.sql`
      insert into drive_files (user_id, scene_id, drive_file_id, role, pushed_seq, pushed_md5, drive_state)
      values (${me.id}, ${scene.id}, ${body.driveFileId}, 'import', ${seq}, ${body.md5}, ${ctx.sql.json(state as any)})`;
  } catch (error) {
    ctx.rooms.drop(scene.id);
    await deleteScene(ctx.sql, scene.id);
    throw (error as { code?: string }).code === "23505" ? new HttpError(409, "This file is being imported right now") : error;
  }
  countStat("imports");
  return { status: "imported", id: scene.id, name: scene.name, version: String(seq) };
};

/** an import record from before Drive's elements were kept (known.base): the cloud versions they were imported as, where still kept */
const cloudBasesOf = async (ctx: Ctx, sceneId: string, ids: string[], known: DriveState) => {
  const bases = new Map<string, El>();
  if (known.base || !ids.length) {
    return bases;
  }
  const rows = await ctx.sql<{ data: El }[]>`select data from element_versions where scene_id = ${sceneId} and id in ${ctx.sql(ids)}`;
  for (const { data } of rows) {
    if (data.version === known.elements[data.id]?.[2]) {
      bases.set(data.id, data);
    }
  }
  return bases;
};

/** the file changed in Drive since its import: what changed there, per element into the cloud scene */
const mergeIntoScene = async (ctx: Ctx, me: Importer, body: ImportBody, file: DriveFile, record: ImportRecord, scene: SceneRow): Promise<Outcome> => {
  const parsed = file.scene;
  await storeSceneImages(ctx, scene, me, parsed.files);
  const elements = parsed.elements;
  const known: DriveState = record.drive_state ?? { elements: {}, appState: {} };
  const room = ctx.rooms.get(scene.id);
  const current = (await room.current()).elements;
  const kept = keptIds(elements, file.kept, file.unidentified, known);
  const changes = mergeChanges(elements, known, current, await cloudBasesOf(ctx, scene.id, changedIds(elements, known), known), kept);
  let result: Awaited<ReturnType<typeof room.submit>>;
  try {
    result = await room.submit(
      { id: importBatchId(body.driveFileId, body.md5, record.pushed_seq ?? 0), elements: changes, doc: mergeDocOf(parsed.doc, known) },
      { by: me.id, role: "owner", email: me.email, kind: "import", signedInAt: me.signedInAt, ...(me.sid ? { sid: me.sid } : {}) },
      file.bytes,
    );
  } catch (error) {
    throw submitError(error);
  }
  const taken = new Map((result.accepted?.elements ?? []).map((el) => [el.id, el.version]));
  const after = await versionsNow(ctx, scene.id);
  const changed = new Set(changes.map((change) => change.el.id));
  // the cloud version each element was merged as: taken now, as before (Drive didn't change it), or as the scene has it
  const mergedAs = (id: string) => {
    const before = changed.has(id) ? undefined : known.elements[id]?.[2];
    return taken.get(id) ?? before ?? after(id);
  };
  const state = withKept(driveStateOf(elements, parsed.doc.appState, mergedAs), known, kept);
  await ctx.sql`
    update drive_files set pushed_md5 = ${body.md5}, pushed_seq = ${result.seq}, drive_state = ${ctx.sql.json(state as any)}
     where drive_file_id = ${body.driveFileId} and role = 'import' and user_id = ${me.id}`;
  return { status: "merged", id: scene.id, name: scene.name, version: String(result.seq) };
};

/** what to do with the file, then do it */
const runImport = async (ctx: Ctx, me: Importer, body: ImportBody, google: Ownership): Promise<Outcome> => {
  const record = await recordOf(ctx, body.driveFileId);
  const scene = record ? await sceneById(ctx.sql, record.scene_id) : null;
  const action = importAction({
    userId: me.id,
    owner: google.owner,
    copy: body.copy,
    record,
    scene: scene ? { trashed: !!scene.trashed_at } : null,
    md5: body.md5,
  });
  switch (action) {
    case "notOwner":
      throw new HttpError(409, `This file belongs to ${google.ownerEmail ?? "someone else"} in Google Drive: only they can import it as the scene. You can make your own copy.`, {
        notOwner: true,
        owner: google.ownerEmail,
      });
    case "otherAccount":
      throw new HttpError(409, "This file was imported by another Kurviq account. You can make your own copy.", { notOwner: true, owner: google.ownerEmail });
    case "trashed":
      throw new HttpError(409, `Its scene "${scene!.name}" is in your trash: restore it first to import the changes`, { trashed: true, id: scene!.id });
    case "unchanged":
      return { status: "unchanged", id: scene!.id, name: scene!.name, version: String(scene!.seq) };
    case "merge":
      return withDropped(body, (file) => mergeIntoScene(ctx, me, body, file, record!, scene!));
    case "copy":
      return withDropped(body, async (file) => {
        const { scene: copy, seq } = await createFromFile(ctx, me, body, file);
        return { status: "copied", id: copy.id, name: copy.name, version: String(seq) };
      });
    default:
      return withDropped(body, (file) => importNew(ctx, me, body, file));
  }
};

/** the file's content parsed once (a scene file, else 400) and used; how many entries were left out is in the outcome */
const withDropped = async (body: ImportBody, run: (file: DriveFile) => Promise<Outcome>): Promise<Outcome> => {
  const file = driveFileOf(body.json);
  return { ...(await run(file)), dropped: file.dropped };
};

/** how a refused or failed import is noted: skipped (someone else's file: "notOwner", a scene in the trash: "trashed") or failed (why) */
const failureOf = (error: unknown): { status: "skipped" | "failed"; detail: string } => {
  if (!(error instanceof HttpError)) {
    return { status: "failed", detail: "Something went wrong on Kurviq's server" };
  }
  if (error.extra.notOwner === true) {
    return { status: "skipped", detail: "notOwner" };
  }
  if (error.extra.trashed === true) {
    return { status: "skipped", detail: "trashed" };
  }
  return { status: "failed", detail: error.message };
};

/** POST /api/scenes/import */
const importFile = async (ctx: Ctx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse) => {
  const me: Importer = { ...(await requireUser(ctx, id)), ...signInOf(id) };
  const token = googleTokenOf(req.headers["x-google-token"]);
  // admitted once for the whole import (a merge too) before its body is read; inside, nothing takes the gate again
  await admitted(req, () => importNow(ctx, id, me, token, req, res));
};

const importNow = async (ctx: Ctx, id: EdgeIdentity, me: Importer, token: ReturnType<typeof googleTokenOf>, req: IncomingMessage, res: ServerResponse) => {
  const body = importBody(await readAdmitted<Record<string, unknown>>(req));
  // after the wait for the gate (a sign-out meanwhile makes nothing; one later is refused by the room at the commit)
  await requireStillSignedIn(ctx, id);
  let outcome: Outcome;
  try {
    const google = checkedOwnership(await askGoogle(ctx.googleApiBase, token, body.driveFileId, ctx.fetch), me.email, body.md5);
    outcome = await runImport(ctx, me, body, google);
  } catch (error) {
    await logImport(ctx, me, { ...body, dropped: 0 }, { sceneId: null, ...failureOf(error) });
    throw error;
  }
  await logImport(ctx, me, { ...body, dropped: outcome.dropped ?? 0 }, { sceneId: outcome.id, status: outcome.status === "unchanged" ? "skipped" : "done", detail: IMPORT_DETAIL[outcome.status] });
  json(res, 200, { ...outcome, dropped: outcome.dropped ?? 0 });
};

/** GET /api/scenes/imports */
const listImports = async (ctx: Ctx, id: EdgeIdentity, res: ServerResponse) => {
  const me = await requireUser(ctx, id);
  const rows = await ctx.sql<{ drive_file_id: string; name: string; scene_id: string | null; scene_name: string | null; status: string; detail: string | null; dropped: number; at: Date }[]>`
    select i.drive_file_id, i.name, i.scene_id, s.name as scene_name, i.status, i.detail, i.dropped, i.at
      from imports i left join scenes s on s.id = i.scene_id
     where i.user_id = ${me.id}
     order by i.at desc limit 200`;
  const files = await ctx.sql<{ drive_file_id: string; scene_id: string; name: string; pushed_md5: string | null }[]>`
    select f.drive_file_id, f.scene_id, s.name, f.pushed_md5
      from drive_files f join scenes s on s.id = f.scene_id
     where f.user_id = ${me.id} and f.role = 'import'`;
  json(res, 200, {
    files: files.map((row) => ({ driveFileId: row.drive_file_id, sceneId: row.scene_id, sceneName: row.name, md5: row.pushed_md5 })),
    imports: rows.map((row) => ({
      driveFileId: row.drive_file_id,
      name: row.name,
      sceneId: row.scene_id,
      sceneName: row.scene_name,
      status: row.status,
      detail: row.detail,
      dropped: row.dropped,
      at: row.at.toISOString(),
    })),
  });
};

/** the import's routes (false: not one of them) */
export const handleImport = async (ctx: Ctx, id: EdgeIdentity, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
  const method = req.method ?? "GET";
  if (url.pathname === "/api/scenes/import") {
    if (method !== "POST") {
      throw new HttpError(405, "Not allowed");
    }
    await importFile(ctx, id, req, res);
    return true;
  }
  if (url.pathname === "/api/scenes/imports") {
    if (method !== "GET") {
      throw new HttpError(405, "Not allowed");
    }
    await listImports(ctx, id, res);
    return true;
  }
  return false;
};
