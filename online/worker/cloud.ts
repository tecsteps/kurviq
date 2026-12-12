// Kurviq cloud scenes at the edge (specs/2026-12-10-cloud-scenes-concept.html):
// the Worker checks who asks (the session cookie, the account's "sign out
// everywhere"), signs it for the server, and forwards the request through
// Cloudflare's tunnel to the Kurviq server on Hetzner. The server trusts
// nothing that isn't signed (online/server/src/edge.ts).
//
//   /api/scenes…   scenes, the live WebSocket, images
//   /api/account   export everything, delete the account, agree to the cloud's privacy terms
//   /api/drive/backup   the Drive backup's setting; turning it on hands the user's
//                  refresh token to the server (./driveBackup.ts)
//   /api/scenes/<id>/public   a link-readable scene's public snapshot: for everyone,
//                  signed out too, cached here for 60 s (guests never reach a room)
//   /api/scenes/<id>/short-link   its short link kurviq.com/pub/<name>: with SERVER_STATE
//                  on the server keeps it; off, it is in D1 here (./pubStore.ts) and the
//                  server only says the person's role (cloudShortLink)
//   /api/agents…   the agents an account allowed (SERVER_STATE on): through the Origin check
//                  here, not the "cloud scenes on" gate (revoke-key needs no account)
//
// A server tab (./serverTab.ts, its own cookie) reaches only the routes of its
// table, signed with kind "server".
//
// CLOUD_SCENES (wrangler.jsonc): "off" (default), "owner" (only the accounts
// in CLOUD_OWNERS), "on" (everyone signed in). Secrets: EDGE_SECRET (shared
// with the server), CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET (the tunnel
// hostname's Cloudflare Access service token).

import { allowed, refusalOf } from "../server/src/access";
import { pubNameProblem } from "../../scenes-plugin/src/online/pubName";
import { readJson } from "./bytes";
import { database } from "./database";
import { claimPubIn, freePubIn, pubNameIn } from "./pubStore";
import { cookieSession, revokedEverywhere } from "./auth";
import { backupGrant } from "./driveBackup";
import { GRANT_HEADER } from "../server/src/driveGrant";
import { PRIVATE_HEADERS, sendToServer, serverStateOn } from "./serverState";
import { forgetServerSessionsOf } from "./serverSession";
import { serverTabUser } from "./serverTab";

import type { Role } from "../server/src/access";
import type { EdgeUser } from "../server/src/edge";
import type { AuthEnv } from "./auth";
import type { D1 } from "./database";

export type CloudEnv = AuthEnv & {
  CLOUD_SCENES?: string;
  /** emails (comma separated) that get cloud scenes while CLOUD_SCENES is "owner" */
  CLOUD_OWNERS?: string;
  /** where the server is: the tunnel's hostname (https://origin.kurviq.com) */
  CLOUD_ORIGIN?: string;
  EDGE_SECRET?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  /** D1 (short links while SERVER_STATE is off) */
  FEEDBACK?: D1;
};

/** the scenes, (/api/drive/backup) the Drive backup's setting (./driveBackup.ts), and (/api/account) export, delete and the cloud terms agreed */
const CLOUD_PATH = /^\/api\/(?:scenes|drive|account|agents)(?:\/|$)/;
/** the agents an account allowed (online/server/src/agents/agentsApi.ts) */
const AGENTS_PATH = /^\/api\/agents(?:\/|$)/;
/** reads anyone may make (the server checks the scene's link access): the public snapshot, a Drive file's public cloud scene */
const PUBLIC_PATH = /^\/api\/scenes\/(?:[0-9a-f-]{36}\/public|drive\/[\w-]{10,200})$/;
/** how long the edge keeps a public snapshot (the server says the same in Cache-Control) */
export const PUBLIC_CACHE_SECONDS = 60;
const HEALTH_PATH = "/api/health";

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/** cloud scenes for this account? */
export const cloudFor = (env: CloudEnv, email: string | null) => {
  const mode = env.CLOUD_SCENES ?? "off";
  if (mode === "on") {
    return !!email;
  }
  if (mode !== "owner" || !email) {
    return false;
  }
  const owners = (env.CLOUD_OWNERS ?? "")
    .split(",")
    .map((owner) => owner.trim().toLowerCase())
    .filter(Boolean);
  return owners.includes(email.trim().toLowerCase());
};

/** the signed-in user of a request (null: signed out, or signed out everywhere since; "unknown": that can't be told now) */
const userOf = async (request: Request, env: CloudEnv): Promise<EdgeUser | null | "unknown"> => {
  // (sessions on the server, SERVER_STATE on: it may not be reachable right now)
  const session = await cookieSession(request, env).catch(() => "unknown" as const);
  if (session === "unknown") {
    return session;
  }
  if (!session?.sub || !session.user?.email) {
    return null;
  }
  const revoked = await revokedEverywhere(env, session);
  if (revoked === "unknown") {
    return "unknown";
  }
  if (revoked) {
    return null;
  }
  return {
    sub: session.sub,
    email: session.user.email,
    name: session.user.name,
    avatar: session.user.avatarUrl,
    verified: session.user.verified === true,
    ...(session.iat ? { signedInAt: session.iat } : {}),
    // the session's id (SERVER_STATE on): the server closes its sockets when it ends
    ...(session.sid ? { sid: session.sid } : {}),
  };
};

/** headers that never travel to the server (the session cookie, the user's own claims) */
/** the account of the tab's space (scenes-plugin/src/homes/cloud.ts) */
export const ACCOUNT_HEADER = "x-kurviq-account";

const DROPPED = [ACCOUNT_HEADER, "cookie", "authorization", "x-kurviq-user", "x-kurviq-ts", "x-kurviq-ip", "x-kurviq-sig", "cf-access-client-id", "cf-access-client-secret", "x-kurviq-session", GRANT_HEADER, ...PRIVATE_HEADERS];

/** how long the edge keeps the public health answer (each one costs the server a few queries) */
export const HEALTH_CACHE_SECONDS = 5;

/** public: only whether the server is fine (the details: on the server, docs/server/RUNBOOK.md); cached a few seconds at the edge */
const publicHealth = async (request: Request, env: CloudEnv, url: URL) => {
  const cache = edgeCache();
  const key = new Request(`${url.origin}${HEALTH_PATH}`, { method: "GET" });
  const hit = await cache?.match(key).catch(() => undefined);
  if (hit) {
    return hit;
  }
  const health = await forward(new Request(request.url, { method: "GET" }), env, url, null, false);
  const body = (await health.json().catch(() => ({}))) as { ok?: boolean };
  const ok = health.status === 200 && body.ok === true;
  const out = new Response(JSON.stringify({ ok }), { status: ok ? 200 : 503, headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${HEALTH_CACHE_SECONDS}` } });
  await cache?.put(key, out.clone()).catch(() => {});
  return out;
};

/** the account the tab's space belongs to (header from the app) is not the one signed in now (another tab switched accounts) */
export const wrongAccount = (request: Request, user: EdgeUser | null) => {
  const account = request.headers.get(ACCOUNT_HEADER);
  return !!account && account.trim().toLowerCase() !== (user?.email ?? "").trim().toLowerCase();
};

/** a socket or a change: only from Kurviq's own pages (browsers always send Origin for those) */
const foreignChange = (request: Request, url: URL, webSocket: boolean) => (webSocket || !["GET", "HEAD"].includes(request.method)) && request.headers.get("Origin") !== url.origin;

/** cloud scenes are switched on at all (for someone) and the server is configured */
const cloudOn = (env: CloudEnv) => (env.CLOUD_SCENES ?? "off") !== "off" && !!env.CLOUD_ORIGIN && !!env.EDGE_SECRET;

/** the edge's cache (Cloudflare's; none in tests) */
const edgeCache = (): Cache | null => (globalThis as { caches?: { default?: Cache } }).caches?.default ?? null;

/**
 * A public read: forwarded signed out (no cookie, no identity), so the answer
 * is the same for everyone and can be cached; the public snapshot for 60 s.
 */
const publicRead = async (request: Request, env: CloudEnv, url: URL) => {
  if (!cloudOn(env)) {
    return answer(404, { error: "Kurviq cloud scenes are not switched on" });
  }
  const snapshot = url.pathname.endsWith("/public");
  const cache = snapshot ? edgeCache() : null;
  const key = new Request(`${url.origin}${url.pathname}`, { method: "GET" });
  const hit = await cache?.match(key).catch(() => undefined);
  if (hit) {
    return hit;
  }
  const response = await forward(new Request(request.url, { method: "GET" }), env, url, null, false);
  if (snapshot && response.status === 200) {
    const out = new Response(response.body, response);
    out.headers.set("Cache-Control", `public, max-age=${PUBLIC_CACHE_SECONDS}`);
    await cache?.put(key, out.clone()).catch(() => {});
    return out;
  }
  return response;
};

/** the cloud scene imported from a Drive file, if anyone with the link may read it (short links, ./pubLinks.ts) */
export const cloudSceneOfDriveFile = async (env: CloudEnv, driveFileId: string, origin: string): Promise<{ id: string; name: string } | null> => {
  if (!cloudOn(env) || !/^[\w-]{10,200}$/.test(driveFileId)) {
    return null;
  }
  const url = new URL(`/api/scenes/drive/${driveFileId}`, origin);
  const response = await forward(new Request(url, { method: "GET" }), env, url, null, false).catch(() => null);
  if (response?.status !== 200) {
    return null;
  }
  const body = (await response.json().catch(() => null)) as { id?: unknown; name?: unknown } | null;
  return typeof body?.id === "string" && typeof body.name === "string" ? { id: body.id, name: body.name } : null;
};

/** a cloud scene a Drive file was imported into, as found for the person asking; open: anyone with the link may read it */
export type ImportedScene = { id: string; name: string; open: boolean };

/**
 * The cloud scene imported from a Drive file (concept, "Import": old
 * /s/<driveFileId>/… links and short links lead there, ./shared.ts): the
 * link-readable one for anyone; else, signed in with Kurviq cloud, the one
 * this person may read (the server's GET /api/scenes/drive/<id>/scene, which
 * answers everyone else the same 404). Null: none for them, or it can't be
 * told now (the Drive page as before). Never names a scene to someone who
 * can't open it.
 */
export const importedSceneFor = async (request: Request, env: CloudEnv, driveFileId: string, origin: string): Promise<ImportedScene | null> => {
  const open = await cloudSceneOfDriveFile(env, driveFileId, origin);
  if (open) {
    return { ...open, open: true };
  }
  if (!cloudOn(env) || !/^[\w-]{10,200}$/.test(driveFileId)) {
    return null;
  }
  const user = await userOf(request, env).catch(() => null);
  if (!user || user === "unknown" || !cloudFor(env, user.email)) {
    return null;
  }
  const url = new URL(`/api/scenes/drive/${driveFileId}/scene`, origin);
  const response = await forward(new Request(url, { method: "GET" }), env, url, user, false).catch(() => null);
  if (response?.status !== 200) {
    return null;
  }
  const body = (await response.json().catch(() => null)) as { id?: unknown; name?: unknown } | null;
  return typeof body?.id === "string" && typeof body.name === "string" ? { id: body.id, name: body.name, open: false } : null;
};

/** cloud scenes off for this user: /api/scenes/me says so (and who is signed in), everything else is not there */
const cloudOff = (url: URL, user: EdgeUser | null) =>
  url.pathname === "/api/scenes/me"
    ? answer(200, { signedIn: !!user, enabled: false, ...(user ? { user: { email: user.email } } : {}) })
    : answer(404, { error: "Kurviq cloud scenes are not switched on" });

/** the server deleted the account (DELETE /api/account answered 200) */
const accountDeleted = (request: Request, url: URL, response: Response) =>
  response.status === 200 && request.method === "DELETE" && url.pathname.replace(/\/$/, "") === "/api/account";

export const handleCloud = async (request: Request, env: CloudEnv, url: URL): Promise<Response | null> => {
  if (url.pathname === HEALTH_PATH && env.CLOUD_ORIGIN) {
    return publicHealth(request, env, url);
  }
  if (!CLOUD_PATH.test(url.pathname)) {
    return null;
  }
  if (PUBLIC_PATH.test(url.pathname) && request.method === "GET") {
    return publicRead(request, env, url);
  }
  const webSocket = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  if (foreignChange(request, url, webSocket)) {
    return answer(403, { error: "Only kurviq.com may do this" });
  }
  const signedIn = await userOf(request, env);
  if (signedIn === "unknown") {
    return answer(503, { error: "Kurviq can't check your sign-in right now. Try again in a moment.", offline: true });
  }
  if (AGENTS_PATH.test(url.pathname)) {
    return serverStateOn(env) && !webSocket ? forward(request, env, url, signedIn, false) : answer(404, { error: "Not found" });
  }
  return cloudRequest(request, env, url, signedIn, webSocket);
};

/** a request to the cloud scenes of the person signed in (or of a server tab) */
const cloudRequest = async (request: Request, env: CloudEnv, url: URL, signedIn: EdgeUser | null, webSocket: boolean): Promise<Response> => {
  // no session: maybe a server tab (only the routes of its table)
  const serverTab = signedIn ? null : await serverTabUser(request, env, url, webSocket);
  if (serverTab instanceof Response) {
    return serverTab;
  }
  const user = signedIn ?? serverTab;
  const enabled = cloudFor(env, user?.email ?? null) && !!env.CLOUD_ORIGIN && !!env.EDGE_SECRET;
  if (!enabled) {
    return cloudOff(url, user);
  }
  if (wrongAccount(request, user)) {
    return answer(409, { error: "This tab belongs to another Google account than the one signed in now. Reload the page.", notConnected: true, wrongAccount: true });
  }
  const shortLink = SHORT_LINK_PATH.exec(url.pathname);
  if (shortLink && !serverStateOn(env)) {
    return cloudShortLink(request, env, url, user, shortLink[1]);
  }
  // turning on the Drive backup: the user's refresh token goes along, for the server only
  const grant = await backupGrant(request, env, url, user);
  if (grant instanceof Response) {
    return grant;
  }
  const response = await forward(request, env, url, user, webSocket, grant ?? {});
  if (user && accountDeleted(request, url, response)) {
    forgetServerSessionsOf(user.sub); // this isolate's kept sessions of the account: not signed for the server any more
    await endOldSignIns(env, user.sub);
  }
  return response;
};

/** a cloud scene's short link (online/server/src/sharing.ts) */
const SHORT_LINK_PATH = /^\/api\/scenes\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/short-link\/?$/;
/** a claim's body: a name (a few bytes) */
const MAX_SHORT_LINK_BODY = 2000;

type ShortLinkFacts = { role: Role; entry: Role | null; linkAccess: string; name: string | null };

/** the person's role in the scene, as the server's GET /short-link says it (a refusal: the server's answer) */
const shortLinkFacts = async (request: Request, env: CloudEnv, url: URL, user: EdgeUser | null): Promise<ShortLinkFacts | Response> => {
  const headers = new Headers(request.headers);
  headers.delete("Content-Length");
  headers.delete("Content-Type");
  const asked = await forward(new Request(url.toString(), { method: "GET", headers }), env, url, user, false);
  if (asked.status !== 200) {
    return asked;
  }
  const facts = (await asked.json().catch(() => null)) as ShortLinkFacts | null;
  return facts && typeof facts.role === "string" ? { ...facts, entry: typeof facts.entry === "string" ? facts.entry : null } : answer(502, { error: "Kurviq's server can't be reached right now", offline: true });
};

/** PUT {name}: the scene's short link claimed in D1 (the body read before anything is answered) */
const claimCloudShortLink = async (read: Awaited<ReturnType<typeof readJson>>, db: D1, sceneId: string) => {
  if (read === "too-big") {
    return answer(413, { error: "Too long" });
  }
  const body = read === "invalid" ? null : (read.value as { name?: unknown } | null);
  const wanted = typeof body?.name === "string" ? body.name : "";
  const problem = pubNameProblem(wanted);
  if (problem) {
    return answer(400, { error: problem });
  }
  return (await claimPubIn(db, sceneId, wanted)) === "ok" ? answer(200, { name: wanted }) : answer(409, { error: `kurviq.com/pub/${wanted} is already taken` });
};

/**
 * A cloud scene's short link while SERVER_STATE is off: the server decides
 * who may (its GET answers the person's role and their own entry's, or
 * refuses: 404 without access; changing needs Can edit by the entry, not the
 * link), the name is kept in D1 with the Drive files' short links.
 */
const cloudShortLink = async (request: Request, env: CloudEnv, url: URL, user: EdgeUser | null, sceneId: string) => {
  if (!["GET", "PUT", "DELETE"].includes(request.method)) {
    return answer(405, { error: "Not allowed" });
  }
  // a claim's body is read first: answered (a refusal) with its body unread, the local runtime (wrangler dev) broke the
  // connection's next request ("Your worker restarted mid-request", a 503)
  const claim = request.method === "PUT" ? await readJson(request, MAX_SHORT_LINK_BODY) : null;
  const facts = await shortLinkFacts(request, env, url, user);
  if (facts instanceof Response) {
    return facts;
  }
  const db = await database(env.FEEDBACK);
  if (!db) {
    return answer(503, { error: "Short links are not available here" });
  }
  if (request.method === "GET") {
    return answer(200, { ...facts, name: await pubNameIn(db, sceneId) });
  }
  if (!allowed({ role: facts.role, signedIn: !!user, entry: facts.entry }, "shortLink.change")) {
    const refusal = refusalOf(facts.role, "shortLink.change");
    return answer(refusal.status, { error: refusal.message });
  }
  if (request.method === "DELETE") {
    await freePubIn(db, sceneId);
    return answer(200, { name: null });
  }
  return claimCloudShortLink(claim ?? "invalid", db, sceneId);
};

/**
 * An account deleted with the sessions on the server (SERVER_STATE on): its
 * sign-ins sealed here before the switch end too (the account guard's epoch,
 * ./auth.ts legacyAlive), so none can make the account again through the
 * server's takeover. With the state here the app's "sign out everywhere"
 * after the deletion does it, as before.
 */
const endOldSignIns = async (env: CloudEnv, sub: string) => {
  if (!serverStateOn(env) || !env.ACCOUNT) {
    return;
  }
  await env.ACCOUNT.get(env.ACCOUNT.idFromName(sub))
    .fetch("https://account/logout-all", { method: "POST", body: JSON.stringify({ sub }) })
    .catch((error) => console.error("[cloud] the account guard didn't take the deletion", error));
};

/** a request to the server for `user` (signed by ./serverState.ts sendToServer); the server's cookies never come back through here */
const forward = async (request: Request, env: CloudEnv, url: URL, user: EdgeUser | null, webSocket: boolean, extra: Record<string, string> = {}) => {
  const headers = new Headers(request.headers);
  for (const name of DROPPED) {
    headers.delete(name);
  }
  for (const [name, value] of Object.entries(extra)) {
    headers.set(name, value);
  }
  const ip = request.headers.get("CF-Connecting-IP") ?? "";
  const response = await sendToServer(env, request, { path: `${url.pathname}${url.search}`, headers, user, ip, webSocket });
  if (webSocket) {
    return response;
  }
  const out = new Response(response.body, response);
  out.headers.delete("Set-Cookie");
  return out;
};
