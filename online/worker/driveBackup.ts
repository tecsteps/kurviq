// Turning on the Drive backup (PUT /api/drive/backup, forwarded by ./cloud.ts):
// the server needs the user's Google refresh token to write to their Drive
// from its jobs. Until the server has its own sign-in (phase 6) only the
// session cookie holds it, so the Worker hands it over here, once, for this
// one request: encrypted for the server and bound to the user and the moment
// (online/server/src/driveGrant.ts). The browser never sees it; it is never
// logged. Any other request carries no token.

import { GRANT_HEADER, sealGrant } from "../server/src/driveGrant";
import { cookieSession, serverSessionToken } from "./auth";
import { serverStateOn } from "./serverState";

/** the session token for the server (sessions on the server): only on the request that turns the backup on */
export const SESSION_HEADER = "x-kurviq-session";

import type { EdgeUser } from "../server/src/edge";
import type { AuthEnv } from "./auth";

export const BACKUP_PATH = "/api/drive/backup";

const refuse = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/**
 * The header carrying the user's refresh token when the request turns the
 * backup on (null: any other request); a Response when there is none to give.
 */
export const backupGrant = async (request: Request, env: AuthEnv, url: URL, user: EdgeUser | null): Promise<Record<string, string> | Response | null> => {
  if (url.pathname !== BACKUP_PATH || request.method !== "PUT") {
    return null;
  }
  // sessions on the server (SERVER_STATE on): the refresh token is there already; the server takes it from the session named here
  if (serverStateOn(env)) {
    const token = serverSessionToken(request);
    return user && token ? { [SESSION_HEADER]: token } : refuse(401, { error: "Sign in with Google to turn on the backup", needsSignIn: true });
  }
  const session = await cookieSession(request, env);
  if (!user || !env.EDGE_SECRET || !session?.r || session.sub !== user.sub) {
    return refuse(401, { error: "Sign in with Google to turn on the backup", needsSignIn: true });
  }
  if (!session.drive) {
    return refuse(409, { error: "Allow Kurviq into your Google Drive first", needsDrive: true });
  }
  return { [GRANT_HEADER]: await sealGrant(env.EDGE_SECRET, { sub: user.sub, refreshToken: session.r }) };
};
