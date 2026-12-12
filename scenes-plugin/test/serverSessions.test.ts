// Phase 6 sessions (online/server/src/sessions.ts, signIn.ts) and the
// Worker's side of the switch (online/worker/serverState.ts, serverSession.ts):
// the cookie and its lifetime, values sealed by the Worker readable by the
// server and back, the sign-in's pure helpers, the forwarded paths, and (with
// KURVIQ_TEST_PG, a scratch database) the session rows: sliding expiry, the
// install bound to its page, sign out everywhere, a Worker sign-in taken over.
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { legacyAlive, seal as workerSeal, unseal as workerUnseal, withoutEndedLegacy } from "../../online/worker/auth";
import { APP_BUILD_HEADER, FORWARDED_PATH, kurviqCookies, PRIVATE_HEADERS, serverStateOn, toServer } from "../../online/worker/serverState";
import { forgetServerSessions, sessionFromServer } from "../../online/worker/serverSession";
import { connect, migrate } from "../../online/server/src/db";
import { seal, unseal } from "../../online/server/src/sealCompat";
import { STATE_PATH } from "../../online/server/src/serverState";
import {
  createSession,
  endAllSessions,
  expiryOf,
  findSession,
  hashSessionToken,
  isSessionToken,
  MAX_AGE_MS,
  openSessionToken,
  pruneSessions,
  sessionCookie,
  sessionCookieName,
  SLIDING_MS,
  touchSession,
  TOUCH_MS,
} from "../../online/server/src/sessions";
import { forgetAccessTokens, forgetTakeovers, freshAccess, pageSessionOf, googleEndpoints, resolveSession, safeReturn, signInSettings, userOfIdToken } from "../../online/server/src/signIn";
import { tokenKeysOf } from "../../online/server/src/driveToken";

import type { Config } from "../../online/server/src/config";
import type { Sql } from "../../online/server/src/db";

const COOKIE_KEY = randomBytes(32).toString("base64");
const DRIVE_KEY = randomBytes(32).toString("base64");

describe("the session cookie", () => {
  it("is __Host-kq on https (Secure), kq on a local http:// server, HttpOnly, SameSite=Lax, Path=/", () => {
    expect(sessionCookieName("https://kurviq.com")).toBe("__Host-kq");
    expect(sessionCookieName("http://localhost:8790")).toBe("kq");
    const cookie = sessionCookie("https://kurviq.com", "t", SLIDING_MS);
    expect(cookie).toBe(`__Host-kq=t; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SLIDING_MS / 1000}; Secure`);
    expect(sessionCookie("http://localhost:8790", "", 0)).toBe("kq=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
  });

  it("slides 30 days with use and never passes 400 days after the sign-in", () => {
    const start = Date.UTC(2026, 0, 1);
    expect(expiryOf(start, start)).toBe(start + SLIDING_MS);
    expect(expiryOf(start, start + 100 * 86_400_000)).toBe(start + 130 * 86_400_000);
    expect(expiryOf(start, start + 390 * 86_400_000)).toBe(start + MAX_AGE_MS);
  });

  it("tokens are 43 base64url characters; only their hash is kept", () => {
    expect(isSessionToken("a".repeat(43))).toBe(true);
    expect(isSessionToken("a".repeat(42))).toBe(false);
    expect(isSessionToken("abc.def")).toBe(false);
    expect(hashSessionToken("x".repeat(43))).toEqual(hashSessionToken("x".repeat(43)));
    expect(hashSessionToken("x".repeat(43))).toHaveLength(32);
  });
});

describe("values sealed by the Worker and the server", () => {
  it("read both ways with the same COOKIE_KEY (agents' tokens, sign-ins from before)", async () => {
    const env = { COOKIE_KEY } as never;
    const byWorker = await workerSeal(env, { p: "pairing", e: 1 }, "oauth-access");
    expect(await unseal({ current: COOKIE_KEY }, byWorker, "oauth-access")).toEqual({ p: "pairing", e: 1 });
    const byServer = await seal({ current: COOKIE_KEY }, { p: "x" }, "oauth-refresh");
    expect(await workerUnseal(env, byServer, "oauth-refresh")).toEqual({ p: "x" });
    expect(await unseal({ current: COOKIE_KEY }, byServer, "oauth-access")).toBeNull();
  });

  it("a key before a rotation still opens", async () => {
    const old = randomBytes(32).toString("base64");
    const sealed = await seal({ current: old }, 1, "p");
    expect(await unseal({ current: COOKIE_KEY }, sealed, "p")).toBeNull();
    expect(await unseal({ current: COOKIE_KEY, previous: old }, sealed, "p")).toBe(1);
  });
});

describe("the sign-in's helpers", () => {
  it("goes back only to this site or a local install", () => {
    const origin = "https://kurviq.com";
    expect(safeReturn("/scene?x=1", origin)).toEqual({ back: "/scene?x=1", local: false });
    expect(safeReturn("http://draw.test/a", origin)).toEqual({ back: "http://draw.test/a", local: true });
    expect(safeReturn("https://evil.example/", origin)).toEqual({ back: "/", local: false });
    expect(safeReturn("//evil.example", origin)).toEqual({ back: "/", local: false });
    expect(safeReturn("/\\evil", origin)).toEqual({ back: "/", local: false });
  });

  it("uses Google's endpoints, or the fake Google's next to its Drive", () => {
    expect(googleEndpoints("https://www.googleapis.com").token).toBe("https://oauth2.googleapis.com/token");
    expect(googleEndpoints("http://localhost:8790/fake-google/")).toEqual({
      authorize: "http://localhost:8790/fake-google/oauth/authorize",
      token: "http://localhost:8790/fake-google/oauth/token",
      revoke: "http://localhost:8790/fake-google/oauth/revoke",
    });
  });

  it("reads who signed in from the ID token", () => {
    const token = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
    expect(userOfIdToken(token({ sub: "123", email: "a@b.c", email_verified: "true", name: "A" }))).toEqual({
      email: "a@b.c",
      name: "A",
      avatarUrl: null,
      verified: true,
      sub: "123",
    });
    expect(userOfIdToken(token({ sub: "bad sub!", email: "a@b.c" }))?.sub).toBeNull();
    expect(userOfIdToken("garbage")).toBeNull();
  });

  it("is off without its secrets", () => {
    const config = { cookieKey: null, driveTokenKey: DRIVE_KEY, googleClientSecret: "s", googleClientId: "c", googleApiBase: "https://www.googleapis.com" } as unknown as Config;
    expect(signInSettings(config)).toBeNull();
  });
});

describe("the switch (SERVER_STATE)", () => {
  it("is on only when switched on and the server is configured", () => {
    expect(serverStateOn({ SERVER_STATE: "on", CLOUD_ORIGIN: "https://o", EDGE_SECRET: "s" })).toBe(true);
    expect(serverStateOn({ SERVER_STATE: "on", CLOUD_ORIGIN: "https://o" })).toBe(false);
    expect(serverStateOn({ SERVER_STATE: "off", CLOUD_ORIGIN: "https://o", EDGE_SECRET: "s" })).toBe(false);
    expect(serverStateOn({})).toBe(false);
  });

  it("forwards the moved routes, never /internal/ nor the Worker's own", () => {
    for (const path of ["/auth/login", "/auth/callback", "/auth/token", "/auth/logout", "/oauth/token", "/.well-known/oauth-authorization-server", "/mcp", "/mcp/upload/x", `/live/${"k".repeat(32)}`, "/api/feedback", "/api/pub/name"]) {
      expect(FORWARDED_PATH.test(path), path).toBe(true);
      expect(STATE_PATH.test(path) || path.startsWith("/live/"), path).toBe(true);
    }
    for (const path of ["/auth/logout-all", "/internal/session", "/internal/stats/add", "/api/scenes", "/relay/x/ticket", "/contact", "/"]) {
      expect(FORWARDED_PATH.test(path), path).toBe(false);
    }
  });

  it("passes on only Kurviq's cookies", () => {
    expect(kurviqCookies("a=1; __Host-kq=t; kq_google=s; other=2; kq_oauth_state=f")).toBe("__Host-kq=t; kq_google=s; kq_oauth_state=f");
    expect(kurviqCookies(null)).toBe("");
  });
});

describe("the Worker asks the server who a session is", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    forgetServerSessions();
  });
  const env = { SERVER_STATE: "on", CLOUD_ORIGIN: "https://origin.example", EDGE_SECRET: "secret" };
  const session = { a: "access", ae: Date.now() + 3_600_000, user: { email: "a@b.c", name: null, avatarUrl: null }, drive: true, sub: "1", iat: 5 };

  it("signed: the answer without the refresh token, kept 10 s", async () => {
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      expect(headers.get("x-kurviq-sig")).toMatch(/^[0-9a-f]{64}$/);
      return new Response(JSON.stringify({ session }), { headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetch);
    const got = await sessionFromServer(env, { token: "t".repeat(43), local: false });
    // with the session's id: the hex SHA-256 of its token, as the server keeps it (never the token)
    expect(got).toEqual({ ...session, r: "", sid: hashSessionToken("t".repeat(43)).toString("hex") });
    await sessionFromServer(env, { token: "t".repeat(43), local: false });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0][0])).toBe("https://origin.example/internal/session");
  });

  it("a local install's sealed session from before comes back with its new token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ session, token: "n".repeat(43) }))));
    expect((await sessionFromServer(env, { token: "old.sealed", local: true, origin: "http://draw.test" }))?.renewedLocal).toBe("n".repeat(43));
  });

  it("signed out is null; a server that can't answer is an error (never 'signed out')", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ signedOut: true }))));
    expect(await sessionFromServer(env, { token: "u".repeat(43), local: false })).toBeNull();
    expect(await sessionFromServer(env, { token: null, local: false })).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 502 })));
    await expect(sessionFromServer(env, { token: "v".repeat(43), local: false })).rejects.toMatchObject({ status: 503 });
  });
});

describe("sign-ins sealed by the Worker before the switch", () => {
  const COOKIE = Buffer.from(randomBytes(32)).toString("base64");
  /** the account guards' epochs, by Google account id ("down": not answering) */
  const guards = (epochs: Record<string, number | "down">) => ({
    get: (name: string) => ({
      fetch: async () => {
        const epoch = epochs[name];
        if (epoch === "down") {
          throw new Error("down");
        }
        return new Response(JSON.stringify({ epoch: epoch ?? 0 }));
      },
    }),
    idFromName: (name: string) => name,
  });
  const sealed = (env: object, iat: number | undefined, purpose = "kq_google") =>
    workerSeal(env as any, { a: "a", ae: 0, r: "r", user: { email: "a@b.c", name: null, avatarUrl: null }, drive: true, sub: "s1", ...(iat ? { iat } : {}) }, purpose);

  it("go to the server only while sign out everywhere here didn't end them", async () => {
    const env = { COOKIE_KEY: COOKIE, ACCOUNT: guards({ s1: 1_000 }) } as any;
    expect(await legacyAlive(env, await sealed(env, 2_000), "kq_google")).toBe(true);
    expect(await legacyAlive(env, await sealed(env, 500), "kq_google")).toBe(false);
    expect(await legacyAlive(env, await sealed(env, undefined), "kq_google")).toBe(false);
    expect(await legacyAlive(env, await sealed(env, 500, "kq_google_local"), "kq_google")).toBe(false); // not this purpose
    expect(await legacyAlive({ ...env, ACCOUNT: guards({ s1: 0 }) }, await sealed(env, undefined), "kq_google")).toBe(true);
    expect(await legacyAlive({ ...env, ACCOUNT: guards({ s1: "down" }) }, await sealed(env, 2_000), "kq_google")).toBe("unknown");
  });

  it("an ended one is taken out of the request (cookie, /auth/token's body); a guard not answering is an error", async () => {
    const env = { COOKIE_KEY: COOKIE, ACCOUNT: guards({ s1: 1_000 }) } as any;
    const ended = await sealed(env, 500);
    const alive = await sealed(env, 2_000);
    const page = (cookie: string) => new Request("https://kurviq.com/auth/session", { headers: { Cookie: cookie } });
    expect((await withoutEndedLegacy(page(`kq_google=${ended}; other=1`), env)).headers.get("Cookie")).toBe("other=1");
    expect((await withoutEndedLegacy(page(`kq_google=${alive}`), env)).headers.get("Cookie")).toBe(`kq_google=${alive}`);
    // with the server's own session cookie the server doesn't read the sealed one: nothing to check
    expect((await withoutEndedLegacy(page(`__Host-kq=${"t".repeat(43)}; kq_google=${ended}`), env)).headers.get("Cookie")).toContain("kq_google=");
    const token = (session: string) =>
      new Request("https://kurviq.com/auth/token", { method: "POST", body: JSON.stringify({ session, origin: "http://localhost:5" }) });
    const local = await sealed(env, 500, "kq_google_local");
    expect(await (await withoutEndedLegacy(token(local), env)).json()).toEqual({ origin: "http://localhost:5" });
    const fine = await sealed(env, 2_000, "kq_google_local");
    expect(await (await withoutEndedLegacy(token(fine), env)).json()).toEqual({ session: fine, origin: "http://localhost:5" });
    expect(await (await withoutEndedLegacy(token("t".repeat(43)), env)).json()).toEqual({ session: "t".repeat(43), origin: "http://localhost:5" });
    await expect(withoutEndedLegacy(page(`kq_google=${alive}`), { ...env, ACCOUNT: guards({ s1: "down" }) })).rejects.toMatchObject({ status: 503 });
  });
});

describe("requests forwarded to the server", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("carry no user agent, location or forwarding headers: only the signed client address", async () => {
    let sent = new Headers();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        sent = new Headers(init.headers);
        return new Response("{}");
      }),
    );
    const env = { SERVER_STATE: "on", CLOUD_ORIGIN: "https://origin.example", EDGE_SECRET: "secret" };
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    for (const name of PRIVATE_HEADERS) {
      headers[name] = "1.2.3.4";
    }
    headers[APP_BUILD_HEADER] = "c0ffeec0ffee"; // only the Worker names the app's build
    await toServer(env, new Request("https://kurviq.com/feedback", { method: "POST", headers, body: "{}" }), { ip: "1.2.3.4" });
    for (const name of PRIVATE_HEADERS) {
      expect(sent.has(name)).toBe(false);
    }
    expect(sent.get("x-kurviq-ip")).toBe("1.2.3.4");
    expect(sent.get("content-type")).toBe("application/json");
    expect(sent.get(APP_BUILD_HEADER)).toBeNull(); // the tests build no app: the Worker sets none
  });
});

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

describe.skipIf(!BASE)("session rows in Postgres", () => {
  const dbName = `kurviq_sessions_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let admin: Sql;
  let sql: Sql;
  const keys = tokenKeysOf(DRIVE_KEY);
  const config = {
    cookieKey: COOKIE_KEY,
    cookieKeyPrevious: null,
    driveTokenKey: DRIVE_KEY,
    driveTokenKeyPrevious: null,
    googleClientId: "client",
    googleClientSecret: "secret",
    googleApiBase: "http://google.test/fake",
    publicOrigin: "https://kurviq.com",
  } as unknown as Config;

  beforeAll(async () => {
    admin = connect(BASE!, 1);
    await admin.unsafe(`create database ${dbName}`);
    const url = new URL(BASE!);
    url.pathname = `/${dbName}`;
    sql = connect(url.toString(), 4);
    await migrate(sql, path.resolve(MIGRATIONS));
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin?.end();
  });

  const user = async () =>
    (await sql<{ id: string }[]>`insert into users (google_sub, email) values (${randomUUID()}, ${`${randomUUID()}@example.test`}) returning id`)[0].id;

  it("a session: found by its token, sealed refresh token, sliding, run out = gone", async () => {
    const userId = await user();
    const now = Date.now();
    const token = await createSession(sql, keys, { userId, kind: "web", origin: null, refreshToken: "refresh-1", drive: true, now });
    const [row] = await sql<{ id_hash: Buffer; sealed_refresh_token: string }[]>`select id_hash, sealed_refresh_token from sessions where user_id = ${userId}`;
    expect(row.id_hash).toEqual(hashSessionToken(token));
    expect(row.sealed_refresh_token).not.toContain("refresh-1");
    const session = (await findSession(sql, token, { kind: "web", now }))!;
    expect(session.user.id).toBe(userId);
    expect(openSessionToken(keys, session)).toBe("refresh-1");
    expect(await findSession(sql, token, { kind: "install", origin: null, now })).toBeNull();
    expect(await touchSession(sql, session, now + 60_000)).toBe(false);
    expect(await touchSession(sql, session, now + TOUCH_MS + 1)).toBe(true);
    expect(session.expiresAt).toBe(now + TOUCH_MS + 1 + SLIDING_MS);
    expect(await findSession(sql, token, { kind: "web", now: session.expiresAt + 1 })).toBeNull();
    expect(await sql`select 1 from sessions where user_id = ${userId}`).toHaveLength(0);
  });

  it("the local install's session works only from its own page", async () => {
    const userId = await user();
    const token = await createSession(sql, keys, { userId, kind: "install", origin: "http://draw.test", refreshToken: "r", drive: false });
    expect(await findSession(sql, token, { kind: "install", origin: "http://draw.test" })).not.toBeNull();
    expect(await findSession(sql, token, { kind: "install", origin: "http://evil.test" })).toBeNull();
    expect(await findSession(sql, token, { kind: "web" })).toBeNull();
  });

  it("sign out everywhere ends every session (web and install) and raises agent_epoch", async () => {
    const userId = await user();
    const other = await user();
    const web = await createSession(sql, keys, { userId, kind: "web", origin: null, refreshToken: "r", drive: true });
    const install = await createSession(sql, keys, { userId, kind: "install", origin: "http://localhost:5", refreshToken: "r", drive: true });
    const theirs = await createSession(sql, keys, { userId: other, kind: "web", origin: null, refreshToken: "r", drive: true });
    expect(await endAllSessions(sql, userId)).toBe(2);
    expect(await findSession(sql, web, { kind: "web" })).toBeNull();
    expect(await findSession(sql, install, { kind: "install", origin: "http://localhost:5" })).toBeNull();
    expect(await findSession(sql, theirs, { kind: "web" })).not.toBeNull();
    expect((await sql<{ agent_epoch: number; out: boolean }[]>`select agent_epoch, signed_out_at is not null as out from users where id = ${userId}`)[0]).toEqual({ agent_epoch: 1, out: true });
  });

  it("a deleted account's sessions are not found; run-out sessions are pruned", async () => {
    const userId = await user();
    const token = await createSession(sql, keys, { userId, kind: "web", origin: null, refreshToken: "r", drive: true, now: Date.now() - 31 * 86_400_000 });
    expect(await pruneSessions(sql)).toBeGreaterThanOrEqual(1);
    const second = await createSession(sql, keys, { userId, kind: "web", origin: null, refreshToken: "r", drive: true });
    await sql`update users set deleted_at = now() where id = ${userId}`;
    expect(await findSession(sql, token, { kind: "web" })).toBeNull();
    expect(await findSession(sql, second, { kind: "web" })).toBeNull();
  });

  it("a sign-in sealed by the Worker becomes a session once (Google asked first); a revoked grant doesn't", async () => {
    const settings = signInSettings(config)!;
    const idToken = `x.${Buffer.from(JSON.stringify({ sub: `sub-${randomUUID()}`, email: "leg@example.test", email_verified: true })).toString("base64url")}.y`;
    let grantAlive = true;
    const fetch = vi.fn(async () =>
      grantAlive
        ? new Response(JSON.stringify({ access_token: "fresh", expires_in: 3600, scope: "openid https://www.googleapis.com/auth/drive.file", id_token: idToken }))
        : new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    );
    const ctx = { sql, config, fetch: fetch as unknown as typeof globalThis.fetch };
    const legacy = await seal(settings.sealKeys, { a: "old", ae: 0, r: "legacy-refresh", user: { email: "leg@example.test", name: "Leg", avatarUrl: null }, drive: true }, "kq_google");
    const first = await resolveSession(ctx, settings, { kind: "web", presented: null, legacyCookie: legacy, origin: null });
    expect(first?.newToken).toMatch(/^[\w-]{43}$/);
    expect(first?.session.user.email).toBe("leg@example.test");
    // the same sealed cookie again (parallel requests of one page): the same session
    const again = await resolveSession(ctx, settings, { kind: "web", presented: null, legacyCookie: legacy, origin: null });
    expect(again?.newToken).toBe(first?.newToken);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(openSessionToken(settings.tokenKeys, first!.session)).toBe("legacy-refresh");
    grantAlive = false;
    const revoked = await seal(settings.sealKeys, { a: "old", ae: 0, r: "dead", user: { email: "x@example.test", name: null, avatarUrl: null }, drive: true, sub: "s" }, "kq_google");
    expect(await resolveSession(ctx, settings, { kind: "web", presented: null, legacyCookie: revoked, origin: null })).toBeNull();
  });

  it("a sealed sign-in taken over again keeps one row; after sign out everywhere only a newer one is taken over", async () => {
    const settings = signInSettings(config)!;
    const sub = `sub-${randomUUID()}`;
    const email = `${randomUUID()}@example.test`;
    const idToken = `x.${Buffer.from(JSON.stringify({ sub, email, email_verified: true })).toString("base64url")}.y`;
    const fetch = vi.fn(async () => new Response(JSON.stringify({ access_token: "fresh", expires_in: 3600, scope: "openid", id_token: idToken })));
    const ctx = { sql, config, fetch: fetch as unknown as typeof globalThis.fetch };
    const sealed = (iat: number) => seal(settings.sealKeys, { a: "old", ae: 0, r: "legacy-refresh", user: { email, name: null, avatarUrl: null }, drive: false, sub, iat }, "kq_google");
    const old = await sealed(Date.now() - 3_600_000);
    const take = (cookie: string) => resolveSession(ctx, settings, { kind: "web", presented: null, legacyCookie: cookie, origin: null });
    const first = (await take(old))!;
    forgetTakeovers(); // its token was lost (the Worker asked): presented again later
    const second = (await take(old))!;
    expect(second.newToken).not.toBe(first.newToken);
    expect(second.session.idHash).toEqual(hashSessionToken(second.newToken!));
    const userId = second.session.user.id;
    expect(await sql`select 1 from sessions where user_id = ${userId}`).toHaveLength(1);
    expect(await findSession(sql, first.newToken!, { kind: "web" })).toBeNull();
    expect(openSessionToken(settings.tokenKeys, second.session)).toBe("legacy-refresh");

    await endAllSessions(sql, userId);
    expect(await take(old)).toBeNull(); // the memo's token is gone with its row
    forgetTakeovers();
    expect(await take(old)).toBeNull(); // signed in before the sign-out: not taken over
    expect(await sql`select 1 from sessions where user_id = ${userId}`).toHaveLength(0);
    const newer = await sealed(Date.now() + 1_000);
    expect(await take(newer)).not.toBeNull();
    const noTime = await seal(settings.sealKeys, { a: "old", ae: 0, r: "legacy-refresh", user: { email, name: null, avatarUrl: null }, drive: false, sub }, "kq_google");
    forgetTakeovers();
    expect(await take(noTime)).toBeNull(); // no sign-in time counts as before
    // the agent approval page: a sealed cookie from before is taken over there too
    forgetTakeovers();
    const approving = new Request("https://kurviq.com/oauth/approve", { method: "POST", headers: { Cookie: `kq_google=${newer}` } });
    expect((await pageSessionOf(ctx as any, approving))?.user.email).toBe(email);
    expect(await pageSessionOf(ctx as any, new Request("https://kurviq.com/oauth/approve", { method: "POST", headers: { Cookie: `kq_google=${old}` } }))).toBeNull();
  });

  it("Google ending the grant ends the session; a fresh token is cached", async () => {
    forgetAccessTokens();
    const settings = signInSettings(config)!;
    const userId = await user();
    const token = await createSession(sql, settings.tokenKeys, { userId, kind: "web", origin: null, refreshToken: "r", drive: true });
    const session = (await findSession(sql, token, { kind: "web" }))!;
    let answer: Response = new Response(JSON.stringify({ access_token: "a1", expires_in: 3600, scope: "openid" }));
    const fetch = vi.fn(async () => answer);
    const ctx = { sql, config, fetch: fetch as unknown as typeof globalThis.fetch };
    expect(await freshAccess(ctx, settings, session)).toMatchObject({ token: "a1" });
    expect(session.drive).toBe(false);
    await freshAccess(ctx, settings, session);
    expect(fetch).toHaveBeenCalledTimes(1);
    forgetAccessTokens();
    answer = new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    expect(await freshAccess(ctx, settings, session)).toBe("expired");
    expect(await findSession(sql, token, { kind: "web" })).toBeNull();
  });
});
