// Short links kurviq.com/pub/<name> → a scene's Google Drive file (phase 6:
// moved from the Worker's D1, online/worker/pubLinks.ts, same API), or a
// Kurviq cloud scene (its id, a UUID, in the same column: claimed through the
// scene API, ./sharing.ts shortLinkRoute, by its editors). Names are global,
// first come first served, one per file (rules:
// scenes-plugin/src/online/pubName.ts). Stored: the name, the file id, when.
// Nothing about who.
//
//   GET    /api/pub/<name>        { fileId } (404: no such short link; 404 {private: true}: a cloud scene
//                                 that is not link-readable, to someone who may not open it); a file
//                                 imported into a cloud scene the asker may read answers that scene's id (D19)
//   GET    /api/pub?file=<fileId> { name } (null: none)
//   POST   /api/pub               { fileId, name }: give the file this name (its old one is freed)
//   DELETE /api/pub/<name>        free the name
//   GET    /internal/pub/<name>   the Worker's page for /pub/<name>: { fileId } (the Drive file)
//
// Changes need the person's Google access token (Authorization: Bearer):
// Drive must say they can edit the file. The token is used for that one
// question and never kept or logged.

import { PUB_MAX, pubNameProblem } from "../../../scenes-plugin/src/online/pubName";

import { accessOf, allowed } from "./access";
import { isLocalInstall } from "./origins";
import { linkReadable } from "./publicSnapshot";
import { sessionOfRequest } from "./sessions";
import { sceneById } from "./store";
import { jsonResponse, readLimitedText } from "./web";

import type { Sql } from "./db";

export const FILE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;
/** a claim's body: a file id and a name (a few hundred bytes) */
const MAX_BODY = 2000;
const GOOGLE_TIMEOUT_MS = 10_000;

export type PubCtx = { sql: Sql; googleApiBase: string; publicOrigin: string; fetch?: typeof fetch };

/** the Drive file a short name stands for, or null */
export const pubFile = async (sql: Sql, name: string): Promise<string | null> => {
  if (name.length > PUB_MAX || !/^[a-z0-9-]+$/.test(name)) {
    return null;
  }
  const [row] = await sql<{ file_id: string }[]>`select file_id from pub_links where name = ${name}`;
  return row?.file_id ?? null;
};

/** a Kurviq cloud scene's id (a UUID; Drive file ids never have this form) */
export const CLOUD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The cloud scene a short link's id stands for, if anyone with the link may
 * read it: the scene itself (a cloud id), or the one imported from that Drive
 * file (D19). A scene only its people may open is never named.
 */
export const publicCloudScene = async (sql: Sql, fileId: string): Promise<{ id: string; name: string } | null> => {
  const scene = await cloudSceneOf(sql, fileId);
  return scene && linkReadable(scene) ? { id: scene.id, name: scene.name } : null;
};

/** the cloud scene a short link's id stands for: the scene itself (a cloud id), or the one imported from that Drive file */
const cloudSceneOf = async (sql: Sql, fileId: string) => {
  let sceneId: string | null = CLOUD_ID_RE.test(fileId) ? fileId : null;
  if (!sceneId) {
    const [row] = await sql<{ scene_id: string }[]>`select scene_id from drive_files where drive_file_id = ${fileId} and role = 'import'`;
    sceneId = row?.scene_id ?? null;
  }
  return sceneId ? sceneById(sql, sceneId) : null;
};

/**
 * The id of the cloud scene a short link's id stands for, when the person
 * asking (the session of their cookie, signed in on Kurviq's pages) may read
 * it: its people open a scene only they may open (the same rule as the
 * Worker's, online/worker/pubLinks.ts). null: signed out, no access, in the trash.
 */
export const memberCloudScene = async (ctx: PubCtx, request: Request, fileId: string): Promise<string | null> => {
  const session = await sessionOfRequest(ctx.sql, request, ctx.publicOrigin);
  const scene = session ? await cloudSceneOf(ctx.sql, fileId) : null;
  if (!session || !scene || scene.trashed_at) {
    return null;
  }
  const { role, entry } = await accessOf(ctx.sql, scene, session.user.id);
  return allowed({ role, signedIn: true, link: scene.link_access, entry }, "scene.read") ? scene.id : null;
};

/** a file's (or cloud scene's) short name, or null */
export const pubNameOf = async (sql: Sql, fileId: string): Promise<string | null> => {
  const [row] = await sql<{ name: string }[]>`select name from pub_links where file_id = ${fileId}`;
  return row?.name ?? null;
};

/**
 * Give a file (or cloud scene) the short name `wanted` (checked by the
 * caller): its old one is freed in the same step. "taken": another file has it.
 */
export const claimPubName = async (sql: Sql, fileId: string, wanted: string): Promise<"ok" | "taken"> => {
  const [holder] = await sql<{ file_id: string }[]>`select file_id from pub_links where name = ${wanted}`;
  if (holder) {
    return holder.file_id === fileId ? "ok" : "taken";
  }
  try {
    await sql.begin(async (tx) => {
      await tx`delete from pub_links where file_id = ${fileId}`;
      await tx`insert into pub_links (name, file_id) values (${wanted}, ${fileId})`;
    });
  } catch {
    return "taken"; // someone else took it a moment ago (the name is the primary key)
  }
  return "ok";
};

type Verdict = true | "signed-out" | "no-access" | "unreachable";

const trimSlashes = (value: string) => {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end--;
  }
  return value.slice(0, end);
};

/**
 * May this token's owner change the file's short link? To claim one: edit the
 * file, which is not in the bin. To free one: edit it, or own it (in the bin
 * too). "unreachable": Google did not answer.
 */
export const mayChange = async (ctx: PubCtx, token: string, fileId: string, change: "claim" | "free"): Promise<Verdict> => {
  const fields = encodeURIComponent("id,trashed,ownedByMe,capabilities(canEdit)");
  const url = `${trimSlashes(ctx.googleApiBase)}/drive/v3/files/${encodeURIComponent(fileId)}?fields=${fields}&supportsAllDrives=true`;
  let status = 0;
  let data: { trashed?: boolean; ownedByMe?: boolean; capabilities?: { canEdit?: boolean }; error?: { errors?: { reason?: string }[]; status?: string } } | null = null;
  try {
    const res = await (ctx.fetch ?? fetch)(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(GOOGLE_TIMEOUT_MS) });
    status = res.status;
    data = await res.json().catch(() => null);
  } catch {
    return "unreachable";
  }
  if (status === 200) {
    const canEdit = !!data?.capabilities?.canEdit;
    const allowed = change === "claim" ? canEdit && !data?.trashed : canEdit || !!data?.ownedByMe;
    return allowed ? true : "no-access";
  }
  const reason = String(data?.error?.errors?.[0]?.reason ?? data?.error?.status ?? "");
  if (status === 0 || status >= 500 || status === 429 || /rateLimit|RateLimit/.test(reason)) {
    return "unreachable";
  }
  return status === 401 ? "signed-out" : "no-access";
};

type Answer = (status: number, body: unknown) => Response;

const refusal = (json: Answer, verdict: Exclude<Verdict, true>) => {
  if (verdict === "unreachable") {
    return json(503, { error: "Google is not reachable: try again in a moment" });
  }
  if (verdict === "signed-out") {
    return json(401, { error: "Your sign-in has expired: sign in again", code: "signed-out" });
  }
  return json(403, { error: "Only someone who can edit this scene can change its short link" });
};

const readPubLink = async (ctx: PubCtx, request: Request, name: string | null, url: URL, json: Answer) => {
  if (name) {
    const fileId = await pubFile(ctx.sql, name);
    if (!fileId) {
      return json(404, { error: "No such short link" });
    }
    // imported into a link-readable cloud scene: the link opens its public snapshot (a cloud scene's id is a UUID);
    // a cloud scene only its people may open: its id only for them, signed in; anyone else learns only that it is private
    const cloud = (await publicCloudScene(ctx.sql, fileId))?.id ?? (await memberCloudScene(ctx, request, fileId));
    if (!cloud && CLOUD_ID_RE.test(fileId)) {
      return json(404, { error: "This short link leads to a private scene: sign in to open it, if it was shared with you", private: true });
    }
    return json(200, { fileId: cloud ?? fileId });
  }
  const fileId = url.searchParams.get("file") ?? "";
  if (!FILE_ID_RE.test(fileId)) {
    return json(400, { error: "file: a Drive file id" });
  }
  return json(200, { name: await pubNameOf(ctx.sql, fileId) });
};

const claimPubLink = async (ctx: PubCtx, request: Request, token: string, json: Answer) => {
  const text = await readLimitedText(request.body, MAX_BODY);
  if (text === null) {
    return json(413, { error: "Too long" });
  }
  let body: { fileId?: unknown; name?: unknown } | null = null;
  try {
    body = JSON.parse(text || "null");
  } catch {}
  const fileId = typeof body?.fileId === "string" ? body.fileId : "";
  const wanted = typeof body?.name === "string" ? body.name : "";
  if (!FILE_ID_RE.test(fileId) || CLOUD_ID_RE.test(fileId)) {
    return json(400, { error: "fileId: a Drive file id" });
  }
  const problem = pubNameProblem(wanted);
  if (problem) {
    return json(400, { error: problem, code: "invalid" });
  }
  const taken = () => json(409, { error: `kurviq.com/pub/${wanted} is already taken`, code: "taken" });
  const [holder] = await ctx.sql<{ file_id: string }[]>`select file_id from pub_links where name = ${wanted}`;
  if (holder && holder.file_id !== fileId) {
    return taken();
  }
  const verdict = await mayChange(ctx, token, fileId, "claim");
  if (verdict !== true) {
    return refusal(json, verdict);
  }
  return (await claimPubName(ctx.sql, fileId, wanted)) === "ok" ? json(200, { name: wanted }) : taken();
};

const deletePubLink = async (ctx: PubCtx, name: string, token: string, json: Answer) => {
  const fileId = await pubFile(ctx.sql, name);
  if (!fileId) {
    return json(200, { name: null });
  }
  if (CLOUD_ID_RE.test(fileId)) {
    return json(403, { error: "This short link belongs to a Kurviq cloud scene: its editors change it there" });
  }
  const verdict = await mayChange(ctx, token, fileId, "free");
  if (verdict !== true) {
    return refusal(json, verdict);
  }
  await ctx.sql`delete from pub_links where name = ${name} and file_id = ${fileId}`;
  return json(200, { name: null });
};

/** Kurviq's pages and the local install may change links; the local install gets CORS */
const pubHeaders = (request: Request, publicOrigin: string) => {
  const origin = request.headers.get("Origin");
  const trusted = !origin || origin === publicOrigin || isLocalInstall(origin);
  const headers: Record<string, string> = {};
  if (origin && origin !== publicOrigin && trusted) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers.Vary = "Origin";
  }
  return { origin, trusted, headers };
};

const nameOf = (raw: string | undefined): string | null | false => {
  if (!raw) {
    return null;
  }
  try {
    return decodeURIComponent(raw).toLowerCase();
  } catch {
    return false; // malformed percent-encoding (%zz): no name a link could have
  }
};

/** the short-link API (/api/pub…); null for other paths */
export const handlePubApi = async (ctx: PubCtx, request: Request): Promise<Response | null> => {
  const url = new URL(request.url);
  const match = /^\/api\/pub(?:\/([^/]+))?\/?$/.exec(url.pathname);
  if (!match) {
    return null;
  }
  const { origin, trusted, headers } = pubHeaders(request, ctx.publicOrigin);
  const json: Answer = (status, body) => jsonResponse(status, body, headers);
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { ...headers, "Access-Control-Allow-Methods": "GET, POST, DELETE", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Access-Control-Max-Age": "86400" },
    });
  }
  const name = nameOf(match[1]);
  if (name === false) {
    return json(400, { error: "Not a short link name" });
  }
  if (request.method === "GET") {
    return readPubLink(ctx, request, name, url, json);
  }
  // changes: only from Kurviq's pages, with the person's Google access token
  if (!trusted || !origin) {
    return json(403, { error: "Forbidden" });
  }
  const token = /^Bearer (\S{10,4096})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!token) {
    return json(401, { error: "Sign in with Google to make a short link", code: "signed-out" });
  }
  if (request.method === "POST" && !name) {
    return claimPubLink(ctx, request, token, json);
  }
  if (request.method === "DELETE" && name) {
    return deletePubLink(ctx, name, token, json);
  }
  return json(405, { error: "Not allowed" });
};

/** GET /internal/pub/<name> (the Worker's short-link page): the Drive file, or 404 */
export const handleInternalPub = async (sql: Sql, request: Request): Promise<Response | null> => {
  const match = /^\/internal\/pub\/([^/]+)$/.exec(new URL(request.url).pathname);
  if (!match || request.method !== "GET") {
    return null;
  }
  const name = nameOf(match[1]);
  const fileId = name ? await pubFile(sql, name) : null;
  return fileId ? jsonResponse(200, { fileId }) : jsonResponse(404, { error: "No such short link" });
};
