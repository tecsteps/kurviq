// "Sign in with Google" on the server (phase 6; before: online/worker/auth.ts).
// The routes and what the app sees stay the same; what changes is where the
// sign-in lives: a session row (./sessions.ts) instead of an encrypted cookie
// holding Google's refresh token. The refresh token is sealed in the row.
//
//   GET  /auth/login?return=…   sign in with Google (POST: the confirmation page's button, *.test installs)
//   GET  /auth/callback         Google's redirect: code -> tokens -> session -> cookie (or the
//                               local install's token in the URL fragment)
//   POST /auth/token            a valid access token (1 h) for the page ({ connected: false } if
//                               signed out); a sign-in from before phase 6 (the cookie kq_google, the
//                               local install's sealed session) becomes a session row here
//   POST /auth/logout           this browser's session ends
//   POST /internal/session      the Worker asks who a session is (relay tickets, cloud scenes)
//   POST /internal/logout-all   the Worker's "sign out everywhere": every session and agent
//                               token of the account ends, Kurviq's grant at Google is revoked
//
// The local install (loopback, *.test) gets its session token in the URL
// fragment and sends it in the body ({ session }) to /auth/token and
// /auth/logout (CORS for local origins). A *.test address is not loopback, so
// before a session goes there the user confirms once, on a page of its own.

import google from "../../google.json";
import { tokenUrlOf } from "./driveClient";
import { tokenKeysOf } from "./driveToken";
import { HttpError } from "./http";
import { isDevOrigin, isLocalInstall } from "./origins";
import { b64url, sha256, hex, seal, unseal } from "./sealCompat";
import {
  cookieToken,
  createSession,
  deleteSession,
  endAllSessions,
  findSession,
  isSessionToken,
  noteDrive,
  openSessionToken,
  sealedTokensOf,
  sessionCookie,
  sessionOfRequest,
  takeOverRow,
  sidOf,
  SLIDING_MS,
  touchSession,
} from "./sessions";
import { countStat } from "./stats";
import { forgetUser, userOf } from "./store";
import { jsonResponse, readCookie, readLimitedText } from "./web";

import type { Config } from "./config";
import type { Sql } from "./db";
import type { TokenKeys } from "./driveToken";
import type { SealKeys } from "./sealCompat";
import type { StateCtx, WebHandler } from "./serverState";
import type { Session, SessionKind } from "./sessions";

const STATE_COOKIE = "kq_oauth_state";
/** the sign-in cookie before phase 6 (sealed with COOKIE_KEY), and the local install's sealed session */
const LEGACY_COOKIE = "kq_google";
const LEGACY_LOCAL = "kq_google_local";
/** local-install sessions sealed before expiries existed (as in the Worker) */
const LEGACY_LOCAL_DEADLINE = Date.UTC(2027, 0, 31);

const SCOPES = ["openid", "email", "profile", "https://www.googleapis.com/auth/drive.file", "https://www.googleapis.com/auth/drive.install"];
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const REAL_API = "https://www.googleapis.com";

/** the app's view of who is signed in (as the Worker's GoogleUser) */
export type GoogleUser = { email: string; name: string | null; avatarUrl: string | null; verified?: boolean };

/** a sign-in before phase 6 (online/worker/auth.ts Session) */
type LegacySession = { a: string; ae: number; r: string; user: GoogleUser; drive: boolean; sub?: string; iat?: number; exp?: number; lo?: string };

type Flow = { state: string; back: string; local: boolean; consent: boolean; redirect: string; pageState?: string };

const PAGE_STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;

// -----------------------------------------------------------------------------
// settings
// -----------------------------------------------------------------------------

type SignInSettings = { sealKeys: SealKeys; tokenKeys: TokenKeys; clientId: string; clientSecret: string; endpoints: ReturnType<typeof googleEndpoints> };

/** Google's OAuth endpoints for this API base (the fake Google keeps its OAuth next to its Drive) */
export const googleEndpoints = (apiBase: string) => {
  const base = apiBase.endsWith("/") ? apiBase.slice(0, -1) : apiBase;
  return base === REAL_API
    ? { authorize: "https://accounts.google.com/o/oauth2/v2/auth", token: tokenUrlOf(base), revoke: "https://oauth2.googleapis.com/revoke" }
    : { authorize: `${base}/oauth/authorize`, token: tokenUrlOf(base), revoke: `${base}/oauth/revoke` };
};

let settingsCache: { config: Config; settings: SignInSettings | null } | null = null;

/** what sign-in needs (null: not configured on this server: COOKIE_KEY, DRIVE_TOKEN_KEY, GOOGLE_CLIENT_SECRET) */
export const signInSettings = (config: Config): SignInSettings | null => {
  if (settingsCache?.config === config) {
    return settingsCache.settings;
  }
  const clientId = config.googleClientId || google.clientId;
  const settings =
    config.cookieKey && config.driveTokenKey && config.googleClientSecret && clientId
      ? {
          sealKeys: { current: config.cookieKey, previous: config.cookieKeyPrevious },
          tokenKeys: tokenKeysOf(config.driveTokenKey, config.driveTokenKeyPrevious),
          clientId,
          clientSecret: config.googleClientSecret,
          endpoints: googleEndpoints(config.googleApiBase),
        }
      : null;
  settingsCache = { config, settings };
  return settings;
};

// -----------------------------------------------------------------------------
// Google
// -----------------------------------------------------------------------------

type TokenAnswer = { access_token?: string; expires_in?: number; refresh_token?: string; scope?: string; id_token?: string; error?: string };

const exchange = async (ctx: StateCtx, settings: SignInSettings, params: Record<string, string>): Promise<TokenAnswer> => {
  let res: Response;
  try {
    res = await (ctx.fetch ?? fetch)(settings.endpoints.token, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: settings.clientId, client_secret: settings.clientSecret, ...params }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { error: "http_0" };
  }
  if (res.ok) {
    return (await res.json().catch(() => ({ error: "http_0" }))) as TokenAnswer;
  }
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return { error: res.status >= 500 ? `http_${res.status}` : String(body.error || `http_${res.status}`) };
};

const idClaims = (idToken: string | undefined): Record<string, unknown> | null => {
  try {
    return JSON.parse(Buffer.from(String(idToken).split(".")[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
};

export const emailVerified = (claims: { email_verified?: unknown } | null) => claims?.email_verified === true || claims?.email_verified === "true";

/** who signed in, from the ID token (straight from Google's token endpoint, over TLS) */
export const userOfIdToken = (idToken: string | undefined): (GoogleUser & { sub: string | null }) | null => {
  const claims = idClaims(idToken);
  if (!claims?.email) {
    return null;
  }
  const sub = typeof claims.sub === "string" && /^[\w.-]{1,128}$/.test(claims.sub) ? claims.sub : null;
  return {
    email: String(claims.email), // NOSONAR S6551: the ID token's email claim is a string
    name: typeof claims.name === "string" ? claims.name : null,
    avatarUrl: typeof claims.picture === "string" ? claims.picture : null,
    verified: emailVerified(claims),
    sub,
  };
};

const grantsDrive = (scope: string | undefined) => (scope ?? "").split(" ").includes(DRIVE_SCOPE);

/** a 1-hour access token from a refresh token; "unreachable": Google's 5xx or a timeout; "expired": the grant is gone */
const accessFromRefresh = async (ctx: StateCtx, settings: SignInSettings, refreshToken: string) => {
  const answer = await exchange(ctx, settings, { grant_type: "refresh_token", refresh_token: refreshToken });
  if (!answer.access_token) {
    return answer.error?.startsWith("http_") ? ("unreachable" as const) : ("expired" as const);
  }
  return { token: answer.access_token, expiresAt: Date.now() + (answer.expires_in ?? 3600) * 1000, scope: answer.scope, idToken: answer.id_token };
};

/** Kurviq's grant at Google ends (sign out everywhere); tried 3 times within the request, never kept for later */
const revokeAtGoogle = async (ctx: StateCtx, settings: SignInSettings, refreshToken: string, waits = [500, 1_500]) => {
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, waits[attempt - 1])); // NOSONAR S9382: tries in order on purpose
    }
    try {
      const res = await (ctx.fetch ?? fetch)(settings.endpoints.revoke, { // NOSONAR S9382: tries in order on purpose (each after the one before)
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: refreshToken }),
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok || res.status === 400) {
        return true;
      }
    } catch {}
  }
  return false;
};

// -----------------------------------------------------------------------------
// access tokens (memory only: a restart refreshes once per session)
// -----------------------------------------------------------------------------

const accessCache = new Map<string, { token: string; expiresAt: number }>();
const MAX_CACHED = 10_000;

const remember = (session: Pick<Session, "idHash">, token: string, expiresAt: number) => {
  accessCache.delete(session.idHash.toString("hex"));
  accessCache.set(session.idHash.toString("hex"), { token, expiresAt });
  if (accessCache.size > MAX_CACHED) {
    accessCache.delete(accessCache.keys().next().value!);
  }
};

/** for tests */
export const forgetAccessTokens = () => accessCache.clear();

type Fresh = { token: string; expiresAt: number } | "expired" | "unreachable";

/**
 * The session's access token, good for 10 more minutes (refreshed when not).
 * "expired": Google ended the grant (the session is deleted: signed out).
 */
export const freshAccess = async (ctx: StateCtx, settings: SignInSettings, session: Session): Promise<Fresh> => {
  const cached = accessCache.get(session.idHash.toString("hex"));
  if (cached && cached.expiresAt - Date.now() > 10 * 60_000) {
    return cached;
  }
  const refreshToken = openSessionToken(settings.tokenKeys, session);
  if (!refreshToken) {
    // sealed with a key we no longer have: Kurviq's problem, but the session can't work
    console.error("[auth] a session's refresh token doesn't open with DRIVE_TOKEN_KEY(_PREVIOUS)");
    return "unreachable";
  }
  const access = await accessFromRefresh(ctx, settings, refreshToken);
  if (access === "expired") {
    await deleteSession(ctx.sql, session.idHash);
    ctx.sessionEnded?.(sidOf(session.idHash));
    return "expired";
  }
  if (access === "unreachable") {
    return access;
  }
  if (access.scope) {
    await noteDrive(ctx.sql, session, grantsDrive(access.scope));
  }
  // the address' verification can change (the ID token of a refresh says)
  const claims = userOfIdToken(access.idToken);
  if (claims?.email.toLowerCase() === session.user.email.toLowerCase() && claims.verified !== session.user.verified) {
    await userOf(ctx.sql, { sub: session.user.sub, email: session.user.email, name: session.user.name, avatar: session.user.avatar, verified: claims.verified === true, signedInAt: session.createdAt });
    session.user.verified = claims.verified === true;
  }
  remember(session, access.token, access.expiresAt);
  return access;
};

// -----------------------------------------------------------------------------
// sessions from before phase 6 (sealed by the Worker): taken over once
// -----------------------------------------------------------------------------

/** the same sealed sign-in seen again within minutes (parallel requests of one page load) gets the same session */
const migrated = new Map<string, { token: string; at: number }>();

/** for tests */
export const forgetTakeovers = () => migrated.clear();
const MIGRATED_KEPT_MS = 10 * 60_000;

/** an account deleted a moment ago (./store.ts userOf answers 401): signed out */
const signedOutIfDeleted = (error: unknown): null => {
  if (error instanceof HttpError && error.status === 401) {
    return null;
  }
  throw error;
};

/**
 * The account signed out everywhere on the server after this sealed sign-in
 * was made (`iat`; unknown counts as before): it isn't taken over. (Sign-outs
 * done by the Worker before the switch: the Worker doesn't pass such a cookie
 * on, ../../worker/auth.ts legacyAlive.)
 */
export const signedOutSince = async (sql: Sql, sub: string, iat: number | undefined) => {
  const [row] = await sql<{ signed_out_at: Date | null }[]>`select signed_out_at from users where google_sub = ${sub}`;
  return !!row?.signed_out_at && (iat ?? 0) < row.signed_out_at.getTime();
};

/**
 * A sign-in sealed by the Worker becomes a session row. Its refresh token is
 * tried at Google first: a grant revoked meanwhile (sign out everywhere) is
 * not taken over. null: signed out.
 */
const takeOver = async (ctx: StateCtx, settings: SignInSettings, legacy: LegacySession, kind: SessionKind, origin: string | null, sealedText: string) => {
  const memo = hex(await sha256(`${kind}\n${origin ?? ""}\n${sealedText}`));
  const known = migrated.get(memo);
  if (known && Date.now() - known.at < MIGRATED_KEPT_MS) {
    return known.token;
  }
  if (!legacy.r) {
    return null;
  }
  const access = await accessFromRefresh(ctx, settings, legacy.r);
  if (access === "unreachable") {
    throw Object.assign(new Error("Google not reachable"), { status: 503 });
  }
  if (access === "expired") {
    return null;
  }
  const claims = userOfIdToken(access.idToken);
  const sub = legacy.sub ?? claims?.sub;
  if (!sub || !legacy.user?.email) {
    return null;
  }
  if (await signedOutSince(ctx.sql, sub, legacy.iat)) {
    return null;
  }
  const sameAddress = claims?.email.toLowerCase() === legacy.user.email.toLowerCase();
  const verified = sameAddress ? claims.verified === true : legacy.user.verified === true;
  const row = await userOf(ctx.sql, { sub, email: legacy.user.email, name: legacy.user.name, avatar: legacy.user.avatarUrl, verified, ...(legacy.iat ? { signedInAt: legacy.iat } : {}) }).catch(signedOutIfDeleted);
  if (!row) {
    return null; // the account was deleted a moment ago: an old sign-in doesn't make it again
  }
  const drive = access.scope ? grantsDrive(access.scope) : legacy.drive;
  // one row per sealed sign-in: taken over before (its token lost meanwhile), the row gets a new token
  const legacyHash = Buffer.from(memo, "hex");
  const token =
    (await takeOverRow(ctx.sql, settings.tokenKeys, { legacyHash, userId: row.id, refreshToken: legacy.r, drive })) ??
    (await createSession(ctx.sql, settings.tokenKeys, { userId: row.id, kind, origin, refreshToken: legacy.r, drive, legacyHash }));
  const session = await findSession(ctx.sql, token, { kind, origin });
  if (session) {
    remember(session, access.token, access.expiresAt);
  }
  for (const [key, entry] of migrated) {
    if (Date.now() - entry.at >= MIGRATED_KEPT_MS) {
      migrated.delete(key);
    }
  }
  migrated.set(memo, { token, at: Date.now() });
  return token;
};

/** the local install's sealed session from before, unless it ran out or comes from another page */
const legacyLocal = async (settings: SignInSettings, sealed: string, origin: string | null) => {
  const session = await unseal<LegacySession>(settings.sealKeys, sealed, LEGACY_LOCAL);
  const until = session?.exp ?? LEGACY_LOCAL_DEADLINE;
  if (!session || until <= Date.now() || (session.lo && session.lo !== origin)) {
    return null;
  }
  return session;
};

/**
 * The session of a request: { session, token (when it is new: hand it to the
 * browser) } or null (signed out). Kurviq's pages: the cookie (or the
 * Worker's sealed cookie from before); the local install: `presented` (an
 * opaque token, or its sealed session from before).
 */
export const resolveSession = async (
  ctx: StateCtx,
  settings: SignInSettings,
  { kind, presented, legacyCookie, origin }: { kind: SessionKind; presented: string | null; legacyCookie?: string | null; origin: string | null },
): Promise<{ session: Session; newToken?: string } | null> => {
  const bound = kind === "install" ? origin : null;
  if (isSessionToken(presented)) {
    const session = await findSession(ctx.sql, presented, { kind, origin: bound });
    if (session) {
      return { session };
    }
  }
  let legacy: LegacySession | null = null;
  let sealedText = "";
  if (kind === "install" && presented && !isSessionToken(presented)) {
    legacy = await legacyLocal(settings, presented, origin);
    sealedText = presented;
  } else if (kind === "web" && !presented && legacyCookie) {
    legacy = await unseal<LegacySession>(settings.sealKeys, legacyCookie, LEGACY_COOKIE);
    sealedText = legacyCookie;
  }
  if (!legacy) {
    return null;
  }
  const token = await takeOver(ctx, settings, legacy, kind, bound, sealedText);
  const session = token ? await findSession(ctx.sql, token, { kind, origin: bound }) : null;
  return session && token ? { session, newToken: token } : null;
};

// -----------------------------------------------------------------------------
// answers
// -----------------------------------------------------------------------------

const json = (status: number, body: unknown, cookies: string[] = [], corsOrigin?: string) => {
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  cookies.forEach((value) => headers.append("Set-Cookie", value));
  if (corsOrigin) {
    headers.set("Access-Control-Allow-Origin", corsOrigin);
    headers.set("Vary", "Origin");
  }
  return new Response(JSON.stringify(body), { status, headers });
};

const redirect = (location: string, cookies: string[] = []) => {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  cookies.forEach((value) => headers.append("Set-Cookie", value));
  return new Response(null, { status: 302, headers });
};

const plainCookie = (origin: string, name: string, value: string, maxAgeSeconds: number) => {
  const secure = origin.startsWith("https:") ? "; Secure" : "";
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}${secure}`;
};

const userAnswer = (session: Session) => ({
  email: session.user.email,
  name: session.user.name,
  avatarUrl: session.user.avatar,
  verified: session.user.verified,
  sub: session.user.sub,
});

const tokenAnswer = (session: Session, access: { token: string; expiresAt: number }) => ({
  token: access.token,
  expiresAt: new Date(access.expiresAt).toISOString(),
  user: userAnswer(session),
  drive: session.drive,
});

// -----------------------------------------------------------------------------
// the sign-in flow
// -----------------------------------------------------------------------------

/** where to go back to: a path on this site, or a page of the local install (no open redirects) */
export const safeReturn = (value: string | null, origin: string): { back: string; local: boolean } => {
  if (!value || /[\u0000-\u001f\\]/.test(value)) {
    return { back: "/", local: false };
  }
  try {
    const target = new URL(value, origin);
    if (value.startsWith("/") && target.origin === origin) {
      return { back: `${target.pathname}${target.search}`, local: false };
    }
    if (isLocalInstall(target.origin) && target.origin !== origin) {
      return { back: `${target.origin}${target.pathname}${target.search}`, local: true };
    }
  } catch {}
  return { back: "/", local: false };
};

const withParam = (path: string, key: string, value: string) => `${path}${path.includes("?") ? "&" : "?"}${key}=${encodeURIComponent(value)}`;

const startFlow = async (
  ctx: StateCtx,
  settings: SignInSettings,
  flow: { back: string; local: boolean; consent: boolean; hint?: string; redirectUri?: string; pageState?: string },
) => {
  const origin = ctx.config.publicOrigin;
  const callback = flow.redirectUri ?? `${origin}/auth/callback`;
  const state = b64url(crypto.getRandomValues(new Uint8Array(18)));
  const sealed = await seal(
    settings.sealKeys,
    { state, back: flow.back, local: flow.local, consent: flow.consent, redirect: callback, pageState: flow.pageState } satisfies Flow,
    STATE_COOKIE,
  );
  const target = new URL(settings.endpoints.authorize);
  target.searchParams.set("client_id", settings.clientId);
  target.searchParams.set("redirect_uri", callback);
  target.searchParams.set("response_type", "code");
  target.searchParams.set("scope", SCOPES.join(" "));
  target.searchParams.set("access_type", "offline");
  target.searchParams.set("include_granted_scopes", "true");
  target.searchParams.set("state", state);
  // Google hands out a refresh token only on consent: asked for once more when a sign-in came back without one
  target.searchParams.set("prompt", flow.consent ? "consent" : "select_account");
  if (flow.hint) {
    target.searchParams.set("login_hint", flow.hint);
  }
  return redirect(target.toString(), [plainCookie(origin, STATE_COOKIE, sealed, 3600)]);
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

const LOGIN_PARAMS = ["return", "state", "consent", "hint"];

/** "Sign in the Kurviq at http://x.test?": asked before a session goes to a local address that is not loopback */
const confirmLocalPage = (target: string, params: URLSearchParams) => {
  const fields = LOGIN_PARAMS.filter((name) => params.has(name))
    .map((name) => `<input type="hidden" name="${name}" value="${escapeHtml(params.get(name) ?? "")}">`)
    .join("");
  const address = escapeHtml(target);
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Sign in your local Kurviq</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 440px; }
  code { word-break: break-all; }
  button { font: inherit; font-weight: 600; border-radius: 10px; padding: 10px 18px; cursor: pointer; border: 0; background: #6965db; color: #fff; }
  a { color: inherit; }
</style></head>
<body><main>
<h1>Sign in your local Kurviq?</h1>
<p>The Kurviq at <code>${address}</code> asks to use your Google sign-in. It gets access to your Kurviq files in Google Drive.</p>
<p>Only continue if you started this sign-in from your own Kurviq at this address.</p>
<form method="post" action="/auth/login">${fields}<button type="submit">Sign in ${address}</button></form>
<p><a href="/">Cancel</a></p>
</main></body></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
};

const authLogin = async (ctx: StateCtx, settings: SignInSettings, params: URLSearchParams, confirmed: boolean) => {
  const { back, local } = safeReturn(params.get("return"), ctx.config.publicOrigin);
  const pageState = params.get("state");
  if (local && pageState !== null && !PAGE_STATE_RE.test(pageState)) {
    return json(400, { error: "state: 16 to 128 characters of A-Z a-z 0-9 _ -" });
  }
  if (local && !confirmed && !isDevOrigin(new URL(back).origin)) {
    return confirmLocalPage(new URL(back).origin, params);
  }
  return startFlow(ctx, settings, {
    back,
    local,
    consent: params.has("consent"),
    hint: params.get("hint") ?? undefined,
    pageState: local ? (pageState ?? undefined) : undefined,
  });
};

/** back to the page that asked: this site (cookie) or the local install (its session token in the fragment) */
const finish = (ctx: StateCtx, flow: Flow, status: string, token?: string) => {
  const origin = ctx.config.publicOrigin;
  const clearState = plainCookie(origin, STATE_COOKIE, "", 0);
  if (flow.local) {
    const fragment = new URLSearchParams({ "kurviq-google": status });
    if (flow.pageState) {
      fragment.set("kurviq-state", flow.pageState);
    }
    if (token) {
      fragment.set("session", token);
    }
    return redirect(`${flow.back}#${fragment}`, [clearState]);
  }
  const cookies = token ? [clearState, sessionCookie(origin, token, SLIDING_MS), plainCookie(origin, LEGACY_COOKIE, "", 0)] : [clearState];
  return redirect(withParam(flow.back, "google", status), cookies);
};

const authCallback = async (ctx: StateCtx, settings: SignInSettings, request: Request, url: URL) => {
  const flow = await unseal<Flow>(settings.sealKeys, readCookie(request, STATE_COOKIE), STATE_COOKIE);
  if (flow?.state !== url.searchParams.get("state")) {
    console.warn(`[auth] sign-in failed: ${flow ? "state does not match" : "no sign-in started in this browser (state cookie missing)"}`);
    return redirect("/?google=failed", [plainCookie(ctx.config.publicOrigin, STATE_COOKIE, "", 0)]);
  }
  const code = url.searchParams.get("code");
  if (url.searchParams.get("error") || !code) {
    return finish(ctx, flow, "cancelled");
  }
  const answer = await exchange(ctx, settings, { grant_type: "authorization_code", code, redirect_uri: flow.redirect });
  const user = userOfIdToken(answer.id_token);
  if (!answer.access_token || !user?.sub) {
    console.warn(`[auth] sign-in failed: ${answer.error ?? "no account in the ID token"}`);
    return finish(ctx, flow, "failed");
  }
  if (!answer.refresh_token) {
    // allowed before (another browser has the refresh token): ask for consent once more
    if (!flow.consent) {
      return startFlow(ctx, settings, { back: flow.back, local: flow.local, consent: true, hint: user.email, redirectUri: flow.redirect, pageState: flow.pageState });
    }
    console.warn("[auth] sign-in failed: no refresh token, even after consent");
    return finish(ctx, flow, "failed");
  }
  const drive = grantsDrive(answer.scope);
  // a completed sign-in: makes the account again, also one deleted a moment ago (./store.ts userOf)
  const row = await userOf(ctx.sql, { sub: user.sub, email: user.email, name: user.name, avatar: user.avatarUrl, verified: user.verified === true }, { signIn: true });
  const kind: SessionKind = flow.local ? "install" : "web";
  const origin = flow.local ? new URL(flow.back).origin : null;
  const token = await createSession(ctx.sql, settings.tokenKeys, { userId: row.id, kind, origin, refreshToken: answer.refresh_token, drive });
  const session = await findSession(ctx.sql, token, { kind, origin });
  if (session) {
    remember(session, answer.access_token, Date.now() + (answer.expires_in ?? 3600) * 1000);
  }
  if (!flow.local) {
    // the app's sign-in (the local install is not counted)
    countStat("sign_ins", drive ? "drive" : "nodrive");
  }
  return finish(ctx, flow, drive ? "connected" : "nodrive", token);
};

type RouteCtx = { ctx: StateCtx; settings: SignInSettings; request: Request; origin: string | null; local: boolean };

/** the local install's body ({ session }), at most 32 KB (anything bigger is not read) */
const localBody = async (request: Request): Promise<Record<string, unknown>> => {
  const text = (await readLimitedText(request.body, 32 * 1024)) ?? "";
  try {
    const body = text ? JSON.parse(text) : {};
    return body && typeof body === "object" ? body : {};
  } catch {
    return {};
  }
};

/**
 * The session of a request from Kurviq's own pages (the cookie), a sign-in
 * sealed by the Worker before the switch taken over if there is no cookie of
 * the server yet (the agent approval, ./agents/oauth.ts). Throws
 * { status: 503 } when Google can't be asked now.
 */
export const pageSessionOf = async (ctx: StateCtx, request: Request): Promise<Session | null> => {
  const pageOrigin = ctx.config.publicOrigin;
  const settings = signInSettings(ctx.config);
  if (!settings) {
    return sessionOfRequest(ctx.sql, request, pageOrigin);
  }
  const found = await resolveSession(ctx, settings, { kind: "web", presented: cookieToken(request, pageOrigin), legacyCookie: readCookie(request, LEGACY_COOKIE), origin: null });
  return found?.session ?? null;
};

/** the session of a request of the routes below (cookie, or the local install's body) */
const sessionOfRoute = async ({ ctx, settings, request, origin, local }: RouteCtx) => {
  if (local) {
    const body = await localBody(request);
    return resolveSession(ctx, settings, { kind: "install", presented: typeof body.session === "string" ? body.session : null, origin });
  }
  const pageOrigin = ctx.config.publicOrigin;
  return resolveSession(ctx, settings, { kind: "web", presented: cookieToken(request, pageOrigin), legacyCookie: readCookie(request, LEGACY_COOKIE), origin: null });
};

/**
 * The cookies of a browser's token answer: the new session's after a takeover
 * (the old sealed cookie goes), the same one with its new expiry when the
 * session was extended, else none.
 */
const tokenCookies = (request: Request, pageOrigin: string, session: Session, newToken: string | undefined, touched: boolean) => {
  if (newToken) {
    return [sessionCookie(pageOrigin, newToken, SLIDING_MS), plainCookie(pageOrigin, LEGACY_COOKIE, "", 0)];
  }
  return touched ? [sessionCookie(pageOrigin, cookieToken(request, pageOrigin)!, session.expiresAt - Date.now())] : [];
};

const authToken = async (route: RouteCtx) => {
  const { ctx, settings, local, origin } = route;
  const cors = local ? origin! : undefined;
  const pageOrigin = ctx.config.publicOrigin;
  let found: Awaited<ReturnType<typeof sessionOfRoute>>;
  try {
    found = await sessionOfRoute(route);
  } catch {
    return json(503, { error: "Google not reachable" }, [], cors);
  }
  if (!found) {
    // a cookie that names no session (ended elsewhere) goes, and so does the old sealed one
    const clear = local ? [] : [sessionCookie(pageOrigin, "", 0), plainCookie(pageOrigin, LEGACY_COOKIE, "", 0)];
    return json(200, { connected: false }, clear, cors);
  }
  const { session, newToken } = found;
  const access = await freshAccess(ctx, settings, session);
  if (access === "unreachable") {
    return json(503, { error: "Google not reachable" }, [], cors);
  }
  if (access === "expired") {
    // revoked at Google (or the password changed): signed out
    return json(200, { connected: false, expired: true }, local ? [] : [sessionCookie(pageOrigin, "", 0)], cors);
  }
  const touched = await touchSession(ctx.sql, session);
  if (local) {
    // the token the install keeps: a new one after a takeover, else the same
    return json(200, { ...tokenAnswer(session, access), ...(newToken ? { session: newToken } : {}) }, [], cors);
  }
  return json(200, tokenAnswer(session, access), tokenCookies(route.request, pageOrigin, session, newToken, touched));
};

const authLogout = async (route: RouteCtx) => {
  const { ctx, local, origin } = route;
  const pageOrigin = ctx.config.publicOrigin;
  const found = await sessionOfRoute(route).catch(() => null);
  if (found) {
    // only this browser's session: Kurviq's access at Google stays (sign out everywhere ends that); its open sockets close now
    await deleteSession(ctx.sql, found.session.idHash);
    ctx.sessionEnded?.(sidOf(found.session.idHash));
  }
  return json(200, { ok: true }, local ? [] : [sessionCookie(pageOrigin, "", 0), plainCookie(pageOrigin, LEGACY_COOKIE, "", 0)], local ? origin! : undefined);
};

const localPreflight = (origin: string) =>
  new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
      Vary: "Origin",
    },
  });

/** the parameters of a POST /auth/login (the confirmation's form), from Kurviq's own page only */
const confirmedParams = async (request: Request, origin: string) => {
  const from = request.headers.get("Origin");
  const sameOrigin = from ? from === origin : request.headers.get("Sec-Fetch-Site") === "same-origin";
  return sameOrigin ? new URLSearchParams((await readLimitedText(request.body, 8 * 1024)) ?? "") : null;
};

const handleAuth = async (request: Request, ctx: StateCtx, url: URL) => {
  const origin = request.headers.get("Origin");
  const pageOrigin = ctx.config.publicOrigin;
  const local = isLocalInstall(origin) && origin !== pageOrigin;
  if (request.method === "OPTIONS" && local && (url.pathname === "/auth/token" || url.pathname === "/auth/logout")) {
    return localPreflight(origin!);
  }
  const settings = signInSettings(ctx.config);
  if (!settings) {
    if (url.pathname === "/auth/token") {
      return json(200, { connected: false }, [], local ? origin! : undefined);
    }
    return json(503, { error: "Google sign-in is not configured on this Kurviq server" }, [], local ? origin! : undefined);
  }
  const route: RouteCtx = { ctx, settings, request, origin, local };
  const sameSiteOnly = (next: () => Promise<Response>) => (origin !== pageOrigin && !local ? Promise.resolve(json(403, { error: "Forbidden" })) : next());
  switch (`${request.method} ${url.pathname}`) {
    case "GET /auth/login":
      return authLogin(ctx, settings, url.searchParams, false);
    case "POST /auth/login": {
      const params = await confirmedParams(request, pageOrigin);
      return params ? authLogin(ctx, settings, params, true) : json(403, { error: "Forbidden" });
    }
    case "GET /auth/callback":
      return authCallback(ctx, settings, request, url);
    case "POST /auth/token":
      return sameSiteOnly(() => authToken(route));
    case "POST /auth/logout":
      return sameSiteOnly(() => authLogout(route));
    default:
      return json(404, { error: "Not found" });
  }
};

// -----------------------------------------------------------------------------
// the Worker's questions (/internal/*: never forwarded from a browser)
// -----------------------------------------------------------------------------

type InternalAsk = { kind: SessionKind; presented: string | null; legacyCookie: string | null; origin: string | null };

const internalAsk = async (request: Request): Promise<InternalAsk> => {
  const body = await localBody(request);
  const local = body.local === true;
  const text = (key: string) => (typeof body[key] === "string" ? (body[key] as string) : null);
  return { kind: local ? "install" : "web", presented: text("token"), legacyCookie: local ? null : text("legacy"), origin: local ? text("origin") : null };
};

/**
 * POST /internal/session { token, legacy?, local?, origin? }: the session as
 * the Worker's code knows it (online/worker/auth.ts Session, without the
 * refresh token), with an access token good for 10 more minutes.
 */
const internalSession = async (request: Request, ctx: StateCtx, settings: SignInSettings) => {
  const ask = await internalAsk(request);
  let found: Awaited<ReturnType<typeof resolveSession>>;
  try {
    found = await resolveSession(ctx, settings, ask);
  } catch {
    return jsonResponse(503, { unreachable: true });
  }
  if (!found) {
    return jsonResponse(200, { signedOut: true });
  }
  const access = await freshAccess(ctx, settings, found.session);
  if (access === "unreachable") {
    return jsonResponse(503, { unreachable: true });
  }
  if (access === "expired") {
    return jsonResponse(200, { signedOut: true, expired: true });
  }
  await touchSession(ctx.sql, found.session);
  const { session } = found;
  return jsonResponse(200, {
    session: {
      a: access.token,
      ae: access.expiresAt,
      user: { email: session.user.email, name: session.user.name, avatarUrl: session.user.avatar, verified: session.user.verified },
      drive: session.drive,
      sub: session.user.sub,
      iat: session.createdAt,
    },
    ...(found.newToken ? { token: found.newToken } : {}),
  });
};

/** POST /internal/logout-all { token, local?, origin? }: every session of the account ends, agents too, Google's grant is revoked */
const internalLogoutAll = async (request: Request, ctx: StateCtx, settings: SignInSettings) => {
  const ask = await internalAsk(request);
  const found = await resolveSession(ctx, settings, ask).catch(() => null);
  if (!found) {
    return jsonResponse(200, { signedOut: true });
  }
  const refreshToken = openSessionToken(settings.tokenKeys, found.session);
  const sessions = await endAllSessions(ctx.sql, found.session.user.id);
  forgetUser(found.session.user.sub); // its next request reads the new boundary (a session the Worker still has cached is refused)
  ctx.signedOutEverywhere?.(found.session.user.id);
  const revoked = refreshToken ? await revokeAtGoogle(ctx, settings, refreshToken) : false;
  return jsonResponse(200, { sub: found.session.user.sub, sessions, revoked });
};

/**
 * Deleting an account (./account.ts, D54) ends its sessions with it (they
 * cascade), so the app's "sign out everywhere" afterwards finds none and
 * can't revoke Kurviq's grant at Google. The grant is read here before the
 * deletion; the function returned revokes it after (false: nothing to
 * revoke, sign-in not configured, or Google didn't take it).
 */
export const grantRevokerOf = async (ctx: StateCtx, userId: string): Promise<() => Promise<boolean>> => {
  const settings = signInSettings(ctx.config);
  if (!settings) {
    return () => Promise.resolve(false);
  }
  const tokens = new Set<string>();
  for (const session of await sealedTokensOf(ctx.sql, userId)) {
    const token = openSessionToken(settings.tokenKeys, session);
    if (token) {
      tokens.add(token);
    }
  }
  return async () => (await Promise.all([...tokens].map((token) => revokeAtGoogle(ctx, settings, token)))).some(Boolean);
};

/**
 * A grant queued for revocation by an account's deletion (../accountStore.ts
 * CleanupPayload: the session's id and its sealed refresh token): true when
 * done (revoked, or already gone at Google), false when Google didn't take it.
 * Sign-in not configured, or sealed with a key the server doesn't have (a
 * rotation without DRIVE_TOKEN_KEY_PREVIOUS): an error, the server's setup is
 * to be fixed. Either way the job stays queued, tried again later, and shows
 * in /api/health once it keeps failing (./health.ts; RUNBOOK).
 */
export const revokeSealedGrant = async (ctx: StateCtx, grant: { id: string; sealed: string }) => {
  const settings = signInSettings(ctx.config);
  if (!settings) {
    throw new Error("setup: sign-in is not configured on this server (COOKIE_KEY, DRIVE_TOKEN_KEY, GOOGLE_CLIENT_SECRET): not revoked");
  }
  const token = openSessionToken(settings.tokenKeys, { idHash: Buffer.from(grant.id, "hex"), sealedRefreshToken: grant.sealed });
  if (!token) {
    throw new Error("setup: a deleted account's refresh token doesn't open with DRIVE_TOKEN_KEY(_PREVIOUS): not revoked");
  }
  return revokeAtGoogle(ctx, settings, token);
};

/** the sign-in routes; null for any other request */
export const handleSignIn: WebHandler = async (request, ctx) => {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/auth/")) {
    return handleAuth(request, ctx, url);
  }
  if (url.pathname !== "/internal/session" && url.pathname !== "/internal/logout-all") {
    return null;
  }
  const settings = signInSettings(ctx.config);
  if (!settings) {
    return jsonResponse(503, { error: "Sign-in is not configured on this server" });
  }
  if (request.method !== "POST") {
    return jsonResponse(405, { error: "POST only" });
  }
  return url.pathname === "/internal/session" ? internalSession(request, ctx, settings) : internalLogoutAll(request, ctx, settings);
};
