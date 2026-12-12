// Who a session is, when sessions live on Kurviq's server (SERVER_STATE "on",
// ./serverState.ts): the Worker's routes that still need the signed-in person
// (relay tickets on Drive scenes, the cloud scenes' proxy, sign out
// everywhere) ask the server (POST /internal/session). The answer has the
// shape of ./auth.ts's Session without the refresh token, which never leaves
// the server, and an access token good for 10 more minutes.
//
// Answers are kept 10 seconds per isolate (a page's burst of requests asks
// once); "sign out everywhere" takes effect here within those 10 seconds.

import { callServer } from "./serverState";

import type { Session } from "./auth";
import type { ServerStateEnv } from "./serverState";

const KEPT_MS = 10_000;
const MAX_KEPT = 500;
const kept = new Map<string, { at: number; session: Session }>();

/** what the Worker presents: the cookie's token (or the sealed cookie from before), or the local install's */
export type Presented = { token: string | null | undefined; legacy?: string | null; local: boolean; origin?: string | null };

const sha256Hex = async (text: string) => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
};

/** a session token of the server (online/server/src/sessions.ts TOKEN_RE): anything else presented (a sealed session from before) names no session */
const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const keyOf = (ask: Presented) => sha256Hex(`${ask.local ? "install" : "web"}\n${ask.origin ?? ""}\n${ask.token ?? ""}\n${ask.legacy ?? ""}`);

/**
 * The session's id as the server knows it (online/server/src/sessions.ts
 * sidOf: the hex SHA-256 of its token): the token the server handed out just
 * now (a sealed sign-in taken over), else the one presented; none for a
 * sealed one without a new token. Signed into the edge identity (./cloud.ts),
 * so the server closes the sockets of a session when it ends.
 */
export const sidOfSession = (presented: string | null | undefined, renewed: string | undefined) => {
  const token = renewed ?? presented;
  return token && SESSION_TOKEN_RE.test(token) ? sha256Hex(token) : Promise.resolve(undefined);
};

/** for tests */
export const forgetServerSessions = () => kept.clear();

/** an account deleted (./cloud.ts): its sessions kept here are dropped (the server has none of them any more) */
export const forgetServerSessionsOf = (sub: string) => {
  for (const [key, entry] of kept) {
    if (entry.session.sub === sub) {
      kept.delete(key);
    }
  }
};

/**
 * The session, or null (signed out). Throws { status: 503 } when the server
 * can't tell right now (callers answer "try again", never "signed out").
 * A local install's sealed session from before comes back with `renewedLocal`:
 * the new token to hand to the install.
 */
export const sessionFromServer = async (env: ServerStateEnv, ask: Presented): Promise<Session | null> => {
  if (!ask.token && !ask.legacy) {
    return null;
  }
  const key = await keyOf(ask);
  const hit = kept.get(key);
  if (hit && Date.now() - hit.at < KEPT_MS) {
    return hit.session;
  }
  const res = await callServer(env, "/internal/session", { token: ask.token ?? null, legacy: ask.legacy ?? null, local: ask.local, origin: ask.origin ?? null });
  if (!res.ok) {
    throw Object.assign(new Error("the server can't tell who is signed in right now"), { status: 503 });
  }
  const body = (await res.json().catch(() => null)) as { session?: Omit<Session, "r">; token?: string; signedOut?: boolean } | null;
  if (!body?.session) {
    kept.delete(key);
    return null;
  }
  const sid = await sidOfSession(ask.token, body.token);
  const session: Session = { ...body.session, r: "", ...(ask.local && body.token ? { renewedLocal: body.token } : {}), ...(sid ? { sid } : {}) };
  for (const [name, entry] of kept) {
    if (Date.now() - entry.at >= KEPT_MS) {
      kept.delete(name);
    }
  }
  if (kept.size >= MAX_KEPT) {
    kept.delete(kept.keys().next().value!);
  }
  kept.set(key, { at: Date.now(), session });
  return session;
};

/** sign out everywhere on the server: { sub, revoked } of the account, or null (signed out) */
export const logoutAllOnServer = async (env: ServerStateEnv, ask: Presented): Promise<{ sub: string; revoked: boolean } | null> => {
  const res = await callServer(env, "/internal/logout-all", { token: ask.token ?? null, legacy: ask.legacy ?? null, local: ask.local, origin: ask.origin ?? null });
  if (!res.ok) {
    throw Object.assign(new Error("the server can't sign out right now"), { status: 503 });
  }
  kept.clear();
  const body = (await res.json().catch(() => null)) as { sub?: string; revoked?: boolean } | null;
  return typeof body?.sub === "string" ? { sub: body.sub, revoked: body.revoked === true } : null;
};
