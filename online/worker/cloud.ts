// Kurviq cloud scenes at the edge (specs/2026-12-10-cloud-scenes-concept.html):
// the Worker checks who asks (the session cookie, the account's "sign out
// everywhere"), signs it for the server, and forwards the request through
// Cloudflare's tunnel to the Kurviq server on Hetzner. The server trusts
// nothing that isn't signed (online/server/src/edge.ts).
//
//   /api/scenes…   scenes, the live WebSocket, images
//
// CLOUD_SCENES (wrangler.jsonc): "off" (default), "owner" (only the accounts
// in CLOUD_OWNERS), "on" (everyone signed in). Secrets: EDGE_SECRET (shared
// with the server), CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET (the tunnel
// hostname's Cloudflare Access service token).

import { signEdge } from "../server/src/edge";
import { cookieSession, revokedEverywhere } from "./auth";

import type { EdgeUser } from "../server/src/edge";
import type { AuthEnv } from "./auth";

export type CloudEnv = AuthEnv & {
  CLOUD_SCENES?: string;
  /** emails (comma separated) that get cloud scenes while CLOUD_SCENES is "owner" */
  CLOUD_OWNERS?: string;
  /** where the server is: the tunnel's hostname (https://origin.kurviq.com) */
  CLOUD_ORIGIN?: string;
  EDGE_SECRET?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
};

const CLOUD_PATH = /^\/api\/scenes(?:\/|$)/;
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
  const session = await cookieSession(request, env);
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
  return { sub: session.sub, email: session.user.email, name: session.user.name, avatar: session.user.avatarUrl };
};

/** headers that never travel to the server (the session cookie, the user's own claims) */
/** the account of the tab's space (scenes-plugin/src/homes/cloud.ts) */
export const ACCOUNT_HEADER = "x-kurviq-account";

const DROPPED = [ACCOUNT_HEADER, "cookie", "authorization", "x-kurviq-user", "x-kurviq-ts", "x-kurviq-ip", "x-kurviq-sig", "cf-access-client-id", "cf-access-client-secret"];

/** public: only whether the server is fine (the details: on the server, docs/server/RUNBOOK.md) */
const publicHealth = async (request: Request, env: CloudEnv, url: URL) => {
  const health = await forward(new Request(request.url, { method: "GET" }), env, url, null, false);
  const body = (await health.json().catch(() => ({}))) as { ok?: boolean };
  const ok = health.status === 200 && body.ok === true;
  return answer(ok ? 200 : 503, { ok });
};

/** the account the tab's space belongs to (header from the app) is not the one signed in now (another tab switched accounts) */
export const wrongAccount = (request: Request, user: EdgeUser | null) => {
  const account = request.headers.get(ACCOUNT_HEADER);
  return !!account && account.trim().toLowerCase() !== (user?.email ?? "").trim().toLowerCase();
};

/** a socket or a change: only from Kurviq's own pages (browsers always send Origin for those) */
const foreignChange = (request: Request, url: URL, webSocket: boolean) => (webSocket || !["GET", "HEAD"].includes(request.method)) && request.headers.get("Origin") !== url.origin;

export const handleCloud = async (request: Request, env: CloudEnv, url: URL): Promise<Response | null> => {
  if (url.pathname === HEALTH_PATH && env.CLOUD_ORIGIN) {
    return publicHealth(request, env, url);
  }
  if (!CLOUD_PATH.test(url.pathname)) {
    return null;
  }
  const webSocket = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  if (foreignChange(request, url, webSocket)) {
    return answer(403, { error: "Only kurviq.com may do this" });
  }
  const user = await userOf(request, env);
  if (user === "unknown") {
    return answer(503, { error: "Kurviq can't check your sign-in right now. Try again in a moment.", offline: true });
  }
  const enabled = cloudFor(env, user?.email ?? null) && !!env.CLOUD_ORIGIN && !!env.EDGE_SECRET;
  if (url.pathname === "/api/scenes/me" && !enabled) {
    return answer(200, { signedIn: !!user, enabled: false, ...(user ? { user: { email: user.email } } : {}) });
  }
  if (!enabled) {
    return answer(404, { error: "Kurviq cloud scenes are not switched on" });
  }
  if (wrongAccount(request, user)) {
    return answer(409, { error: "This tab belongs to another Google account than the one signed in now. Reload the page.", notConnected: true, wrongAccount: true });
  }
  return forward(request, env, url, user, webSocket);
};

const forward = async (request: Request, env: CloudEnv, url: URL, user: EdgeUser | null, webSocket: boolean) => {
  const path = `${url.pathname}${url.search}`;
  const ip = request.headers.get("CF-Connecting-IP") ?? "";
  const headers = new Headers(request.headers);
  for (const name of DROPPED) {
    headers.delete(name);
  }
  if (env.EDGE_SECRET) {
    for (const [name, value] of Object.entries(await signEdge(env.EDGE_SECRET, { method: request.method, path, user, ip }))) {
      headers.set(name, value);
    }
  }
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers.set("CF-Access-Client-Id", env.CF_ACCESS_CLIENT_ID);
    headers.set("CF-Access-Client-Secret", env.CF_ACCESS_CLIENT_SECRET);
  }
  const target = new URL(path, env.CLOUD_ORIGIN);
  let response: Response;
  try {
    response = await fetch(target.toString(), {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      redirect: "manual",
    });
  } catch {
    return answer(502, { error: "Kurviq's server can't be reached right now", offline: true });
  }
  if (webSocket) {
    return response; // the upgrade answer with its socket, as it is
  }
  const out = new Response(response.body, response);
  out.headers.delete("Set-Cookie");
  if (response.status >= 520 || response.status === 502 || response.status === 503 || response.status === 504) {
    return answer(502, { error: "Kurviq's server can't be reached right now", offline: true });
  }
  return out;
};
