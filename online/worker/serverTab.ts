// The server tab at the edge (specs/2026-12-12-server-tab-concept.md §2): a
// Kurviq tab in the headless browser on Kurviq's server, with its own cookie
// __Host-kqs (kqs on a local http:// dev server) that no other path reads.
// Only the cloud proxy (./cloud.ts) looks at it, and only for a request
// without a normal session: the exact route table first
// (../server/src/serverTabRoutes.ts), then the server's word who it is (POST
// /internal/server-session, never cached: a stopped tab is refused at once).
// The request is signed with kind "server"; the server checks both again.

import { NOT_FOR_SERVER_TAB, SERVER_TAB_TOKEN_RE, serverTabRoute } from "../server/src/serverTabRoutes";
import { callServer, serverStateOn } from "./serverState";

import type { EdgeUser } from "../server/src/edge";
import type { ServerStateEnv } from "./serverState";

/** the cookie's names: __Host-kqs (https), kqs (a local http:// dev server, where wrangler may hand the Worker kurviq.com's address) */
const COOKIE_NAMES = new Set(["__Host-kqs", "kqs"]);

/** the server tab's token a request carries (its cookie), or null */
export const serverTabToken = (request: Request) => {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (at > 0 && COOKIE_NAMES.has(name) && SERVER_TAB_TOKEN_RE.test(value)) {
      return value;
    }
  }
  return null;
};

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

type ServerTabSession = { sub?: unknown; email?: unknown; name?: unknown; avatar?: unknown; sid?: unknown; startedAt?: unknown };

const userOfSession = (session: ServerTabSession | undefined): EdgeUser | null => {
  if (typeof session?.sub !== "string" || typeof session.email !== "string" || typeof session.sid !== "string") {
    return null;
  }
  return {
    sub: session.sub,
    email: session.email,
    name: typeof session.name === "string" ? session.name : null,
    avatar: typeof session.avatar === "string" ? session.avatar : null,
    verified: false,
    ...(typeof session.startedAt === "number" ? { signedInAt: session.startedAt } : {}),
    sid: session.sid,
    kind: "server",
  };
};

/**
 * The server tab of a request without a normal session: null (no such cookie,
 * or its session ended: signed out), the identity to sign (kind "server"), or
 * the answer (a route not in the table: 403; the server not reachable: 503).
 */
export const serverTabUser = async (request: Request, env: ServerStateEnv, url: URL, webSocket: boolean): Promise<EdgeUser | Response | null> => {
  const token = serverTabToken(request);
  if (!token || !serverStateOn(env)) {
    return null;
  }
  if (!serverTabRoute({ method: request.method, path: url.pathname, search: url.searchParams, webSocket })) {
    // its body dropped first: answered with the body unread, the local runtime (wrangler dev) broke the connection's
    // next request ("Your worker restarted mid-request", a 503; as ./cloud.ts cloudShortLink)
    await request.body?.cancel().catch(() => undefined);
    return answer(403, { error: NOT_FOR_SERVER_TAB });
  }
  const res = await callServer(env, "/internal/server-session", { token }).catch(() => null);
  if (!res?.ok) {
    return answer(503, { error: "Kurviq's server can't be reached right now", offline: true });
  }
  const body = (await res.json().catch(() => null)) as { session?: ServerTabSession } | null;
  return userOfSession(body?.session);
};
