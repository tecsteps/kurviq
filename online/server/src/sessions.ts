// Sign-in sessions (phase 6; concept "Security": sessions). A browser holds a
// random 256-bit token: Kurviq's pages in the cookie __Host-kq (HttpOnly,
// Secure, SameSite=Lax, Path=/; plain `kq` on a local http:// dev server,
// where browsers refuse __Host- cookies), the local install in its
// localStorage. We keep only the token's SHA-256, so a database dump holds no
// usable session. Sliding: valid 30 days after its last use, never longer than
// 400 days after the sign-in. The local install's sessions are rows too (kind
// "install", bound to the page's origin), so "sign out everywhere" ends them
// with the others: it deletes every row of the account.

import { createHash, randomBytes } from "node:crypto";

import { openToken, sealToken } from "./driveToken";

import type { Sql } from "./db";
import type { TokenKeys } from "./driveToken";
import { readCookie } from "./web";

export const DAY_MS = 86_400_000;
/** a session ends this long after its last use */
export const SLIDING_MS = 30 * DAY_MS;
/** and never later than this after the sign-in */
export const MAX_AGE_MS = 400 * DAY_MS;
/** last_seen / expires_at are written at most this often per session (and the cookie renewed) */
export const TOUCH_MS = 3_600_000;

export type SessionKind = "web" | "install";

/** a token as handed out: 32 random bytes in base64url (43 characters) */
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export const isSessionToken = (value: unknown): value is string => typeof value === "string" && TOKEN_RE.test(value);

export const newSessionToken = () => randomBytes(32).toString("base64url");

/** what is stored: the token's SHA-256 */
export const hashSessionToken = (token: string) => createHash("sha256").update(token, "utf8").digest();

/** the cookie's name: __Host-kq on https (kurviq.com), kq on a local http:// server */
export const sessionCookieName = (origin: string) => (origin.startsWith("https:") ? "__Host-kq" : "kq");

/** Set-Cookie of a session (maxAgeMs 0: deleted) */
export const sessionCookie = (origin: string, token: string, maxAgeMs: number) => {
  const secure = origin.startsWith("https:") ? "; Secure" : "";
  return `${sessionCookieName(origin)}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}${secure}`;
};

/** when a session used at `now` ends: 30 days on, at most 400 days after it began */
export const expiryOf = (createdAt: number, now: number) => Math.min(createdAt + MAX_AGE_MS, now + SLIDING_MS);

/** the session token a request of Kurviq's pages carries (its cookie) */
export const cookieToken = (request: Request, origin: string) => {
  const value = readCookie(request, sessionCookieName(origin));
  return isSessionToken(value) ? value : null;
};

export type SessionUser = { id: string; sub: string; email: string; name: string | null; avatar: string | null; verified: boolean; agentEpoch: number };

export type Session = {
  idHash: Buffer;
  kind: SessionKind;
  origin: string | null;
  drive: boolean;
  createdAt: number;
  lastSeen: number;
  expiresAt: number;
  sealedRefreshToken: string;
  user: SessionUser;
};

type Row = {
  id_hash: Buffer;
  kind: SessionKind;
  origin: string | null;
  drive: boolean;
  created_at: Date;
  last_seen: Date;
  expires_at: Date;
  sealed_refresh_token: string;
  user_id: string;
  google_sub: string;
  email: string;
  name: string | null;
  avatar: string | null;
  email_verified: boolean;
  agent_epoch: number;
};

const sessionOf = (row: Row): Session => ({
  idHash: row.id_hash,
  kind: row.kind,
  origin: row.origin,
  drive: row.drive,
  createdAt: row.created_at.getTime(),
  lastSeen: row.last_seen.getTime(),
  expiresAt: row.expires_at.getTime(),
  sealedRefreshToken: row.sealed_refresh_token,
  user: { id: row.user_id, sub: row.google_sub, email: row.email, name: row.name, avatar: row.avatar, verified: row.email_verified, agentEpoch: row.agent_epoch },
});

/** the AAD a session's sealed refresh token is bound to: its row */
const sealedFor = (idHash: Buffer) => `session:${idHash.toString("hex")}`;

export const sealSessionToken = (keys: TokenKeys, idHash: Buffer, refreshToken: string) => sealToken(keys, sealedFor(idHash), refreshToken);

export const openSessionToken = (keys: TokenKeys, session: Pick<Session, "idHash" | "sealedRefreshToken">) => openToken(keys, sealedFor(session.idHash), session.sealedRefreshToken);

/**
 * A new session of the account: its token (handed to the browser once, never
 * stored). `legacyHash`: the sign-in sealed by the Worker it takes over
 * (./signIn.ts): that sealed value gets one row, ever (takeOverRow).
 */
export const createSession = async (
  sql: Sql,
  keys: TokenKeys,
  {
    userId,
    kind,
    origin,
    refreshToken,
    drive,
    legacyHash = null,
    now = Date.now(),
  }: { userId: string; kind: SessionKind; origin: string | null; refreshToken: string; drive: boolean; legacyHash?: Buffer | null; now?: number },
) => {
  const token = newSessionToken();
  const idHash = hashSessionToken(token);
  await sql`
    insert into sessions (id_hash, user_id, kind, origin, sealed_refresh_token, drive, created_at, last_seen, expires_at, legacy_hash)
    values (${idHash}, ${userId}, ${kind}, ${origin}, ${sealSessionToken(keys, idHash, refreshToken)}, ${drive},
            ${new Date(now)}, ${new Date(now)}, ${new Date(expiryOf(now, now))}, ${legacyHash})`;
  return token;
};

/**
 * The row an earlier takeover of the same sealed sign-in made (its token was
 * lost: the Worker asked for it, or the browser never stored the cookie):
 * it gets a new token (the row's key and the sealed refresh token move to
 * it), so a sealed cookie presented again and again stays one row. null:
 * none (or it ended).
 */
export const takeOverRow = async (sql: Sql, keys: TokenKeys, { legacyHash, userId, refreshToken, drive }: { legacyHash: Buffer; userId: string; refreshToken: string; drive: boolean }) => {
  const token = newSessionToken();
  const idHash = hashSessionToken(token);
  const moved = await sql`
    update sessions set id_hash = ${idHash}, sealed_refresh_token = ${sealSessionToken(keys, idHash, refreshToken)}, drive = ${drive}, last_seen = now()
     where legacy_hash = ${legacyHash} and user_id = ${userId} and expires_at > now()
     returning 1`;
  return moved.length ? token : null;
};

/**
 * The session of a token, or null: unknown, run out (then deleted), its
 * account deleted, of another kind, or (the local install's) presented from
 * another page than the one it was handed to.
 */
export const findSession = async (sql: Sql, token: string | null | undefined, { kind, origin, now = Date.now() }: { kind: SessionKind; origin?: string | null; now?: number }) => {
  if (!isSessionToken(token)) {
    return null;
  }
  const idHash = hashSessionToken(token);
  const [row] = await sql<Row[]>`
    select s.id_hash, s.kind, s.origin, s.drive, s.created_at, s.last_seen, s.expires_at, s.sealed_refresh_token,
           u.id as user_id, u.google_sub, u.email, u.name, u.avatar, u.email_verified, u.agent_epoch
    from sessions s join users u on u.id = s.user_id
    where s.id_hash = ${idHash} and u.deleted_at is null`;
  if (!row) {
    return null;
  }
  const session = sessionOf(row);
  if (session.expiresAt <= now) {
    await sql`delete from sessions where id_hash = ${idHash}`;
    return null;
  }
  if (session.kind !== kind || (kind === "install" && session.origin !== (origin ?? null))) {
    return null;
  }
  return session;
};

/**
 * Notes the use (at most once an hour): the session runs another 30 days.
 * true when it was written (the cookie is then renewed with the answer).
 */
export const touchSession = async (sql: Sql, session: Session, now = Date.now()) => {
  if (now - session.lastSeen < TOUCH_MS) {
    return false;
  }
  const expiresAt = expiryOf(session.createdAt, now);
  await sql`update sessions set last_seen = ${new Date(now)}, expires_at = ${new Date(expiresAt)} where id_hash = ${session.idHash}`;
  session.lastSeen = now;
  session.expiresAt = expiresAt;
  return true;
};

/** Google's word after a refresh: whether the sign-in still has Drive */
export const noteDrive = async (sql: Sql, session: Session, drive: boolean) => {
  if (session.drive !== drive) {
    await sql`update sessions set drive = ${drive} where id_hash = ${session.idHash}`;
    session.drive = drive;
  }
};

export const deleteSession = async (sql: Sql, idHash: Buffer) => {
  await sql`delete from sessions where id_hash = ${idHash}`;
};

/**
 * Sign out everywhere: every session of the account goes (Kurviq's pages and
 * local installs alike), and every agent token issued before ends (its
 * agent_epoch is raised); a sign-in sealed by the Worker before the switch
 * and signed in before now is not taken over any more (signed_out_at). The
 * number of sessions ended.
 */
export const endAllSessions = async (sql: Sql, userId: string) =>
  sql.begin(async (tx) => {
    const ended = await tx`delete from sessions where user_id = ${userId}`;
    await tx`update users set agent_epoch = agent_epoch + 1, signed_out_at = now() where id = ${userId}`;
    return ended.count;
  });

/** the sealed Google refresh tokens of an account's sessions (read before its deletion: ./signIn.ts grantRevokerOf) */
export const sealedTokensOf = async (sql: Sql, userId: string): Promise<Pick<Session, "idHash" | "sealedRefreshToken">[]> =>
  (await sql<{ id_hash: Buffer; sealed_refresh_token: string }[]>`select id_hash, sealed_refresh_token from sessions where user_id = ${userId}`).map((row) => ({
    idHash: row.id_hash,
    sealedRefreshToken: row.sealed_refresh_token,
  }));

/** sessions that ran out (the retention job) */
export const pruneSessions = async (sql: Sql, now = Date.now()) => (await sql`delete from sessions where expires_at <= ${new Date(now)}`).count;

/** the signed-in session of a request from Kurviq's own pages (the cookie), touched */
export const sessionOfRequest = async (sql: Sql, request: Request, origin: string) => findSession(sql, cookieToken(request, origin), { kind: "web" });
