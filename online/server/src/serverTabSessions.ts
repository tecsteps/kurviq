// The server tab's credential (specs/2026-12-12-server-tab-concept.md §2): its
// own cookie __Host-kqs, never __Host-kq, so every existing session path sees
// "signed out" by construction. The sessions live only here, in the app
// process's memory (sha256 of the token → who): no table, no Google token,
// nothing left after a restart. A session lives as long as its tab
// (./agents/serverTabs.ts adds and removes them).
//
// The Worker asks POST /internal/server-session {token} (never cached) and
// signs the request with kind "server"; the server checks, on every request,
// the route table (./serverTabRoutes.ts) and that the session is still here
// (checkServerTabRequest), and again before a queued change commits
// (./sessions.ts endedSince, ./store.ts stillSignedIn).

import { createHash } from "node:crypto";

import { HttpError } from "./http";
import { NOT_FOR_SERVER_TAB, SERVER_TAB_TOKEN_RE, serverTabRoute } from "./serverTabRoutes";
import { readLimitedText } from "./web";

import type { EdgeIdentity, EdgeUser } from "./edge";
import type { WebHandler } from "./serverState";

export type ServerTabSession = {
  /** the hex SHA-256 of the token (the edge identity's sid) */
  sid: string;
  /** the account (users.id) and who it is */
  user: string;
  sub: string;
  email: string;
  name: string | null;
  avatar: string | null;
  /** ms */
  startedAt: number;
};

const sessions = new Map<string, ServerTabSession>();

/** a token's sid: the hex SHA-256 (as ./sessions.ts sidOf) */
export const sidOfToken = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");

export const addServerTabSession = (session: ServerTabSession) => {
  sessions.set(session.sid, session);
};

/** removed: refused everywhere at once */
export const removeServerTabSession = (sid: string) => sessions.delete(sid);

export const serverTabSessionOf = (sid: string | undefined) => (sid ? (sessions.get(sid) ?? null) : null);

export const serverTabSessionOfToken = (token: string | null | undefined) => (token && SERVER_TAB_TOKEN_RE.test(token) ? serverTabSessionOf(sidOfToken(token)) : null);

/** for tests */
export const clearServerTabSessions = () => sessions.clear();

/** the sid is a live server-tab session (of this account, when given: its id or Google sub) */
export const serverSidAlive = (sid: string | undefined | null, account: { userId?: string; sub?: string } = {}) => {
  const session = serverTabSessionOf(sid ?? undefined);
  if (!session) {
    return false;
  }
  return (account.userId === undefined || account.userId === session.user) && (account.sub === undefined || account.sub === session.sub);
};

/** the sid is one of the server-tab sessions (alive now) */
export const isServerSid = (sid: string | undefined | null) => !!sid && sessions.has(sid);

/** the edge identity of a server tab (kind "server") */
export const isServerTab = (user: EdgeUser | null | undefined): user is EdgeUser & { kind: "server" } => user?.kind === "server";

/**
 * A request signed with kind "server": the route table and the session, both
 * checked now (403 for a route not in the table, 401 when the session ended or
 * isn't this account's). Answers the session.
 */
export const checkServerTabRequest = (id: EdgeIdentity, { method, url, webSocket = false }: { method: string; url: URL; webSocket?: boolean }): ServerTabSession => {
  if (!serverTabRoute({ method, path: url.pathname, search: url.searchParams, webSocket })) {
    throw new HttpError(403, NOT_FOR_SERVER_TAB);
  }
  const session = serverTabSessionOf(id.user?.sid);
  if (!session || session.sub !== id.user?.sub) {
    throw new HttpError(401, "The server tab's session ended", { notConnected: true });
  }
  return session;
};

const jsonResponse = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/**
 * POST /internal/server-session {token}: who the server tab with this cookie
 * is (the Worker asks, never caches), or signedOut.
 */
export const handleServerSessionRoute: WebHandler = async (request) => {
  const url = new URL(request.url);
  if (url.pathname !== "/internal/server-session") {
    return null;
  }
  if (request.method !== "POST") {
    return jsonResponse(405, { error: "POST only" });
  }
  let token: unknown = null;
  try {
    token = (JSON.parse((await readLimitedText(request.body, 1024)) ?? "{}") as { token?: unknown })?.token;
  } catch {}
  const session = typeof token === "string" ? serverTabSessionOfToken(token) : null;
  if (!session) {
    return jsonResponse(200, { signedOut: true });
  }
  return jsonResponse(200, {
    session: { sub: session.sub, email: session.email, name: session.name, avatar: session.avatar, sid: session.sid, startedAt: session.startedAt },
  });
};
