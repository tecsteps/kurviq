// Agent grants (online/server/src/agents/grants.ts, migration 013) and the
// agents API (agents/agentsApi.ts), with a real Postgres (KURVIQ_TEST_PG):
// a signed-in approval makes a grant, tokens carry it (g, r) and die with it;
// refresh tokens rotate (the previous one only for a parallel refresh); a
// browser's "Sign out all agents" leaves a tombstone that also ends tokens
// from before grants; a legacy refresh becomes a legacy grant once; the
// consent page binds its "Allow" to the account it showed; the agents API
// lists, switches and signs out only the account's own grants; retention and
// the account export.
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
import { createHash, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { accountAllows, agentOf, handleAgentsApi } from "../../online/server/src/agents/agentsApi";
import {
  createGrant,
  exchangeLegacy,
  exportGrants,
  GRANT_KEPT_DAYS,
  grantsOf,
  hasWithoutTab,
  legacyName,
  legacyRefused,
  liveGrant,
  PARALLEL_REFRESH_MS,
  pruneGrants,
  revokeAllOf,
  revokePairing,
  rotateRefresh,
  serverTabAccount,
  setWithoutTab,
  TOMBSTONE_KEPT_DAYS,
} from "../../online/server/src/agents/grants";
import { bearerAccess, handleOAuth, pairingName, uploadAccess, uploadToken } from "../../online/server/src/agents/oauth";
import { connect, migrate } from "../../online/server/src/db";
import { tokenKeysOf } from "../../online/server/src/driveToken";
import { seal, unseal } from "../../online/server/src/sealCompat";
import { createSession, sessionCookieName } from "../../online/server/src/sessions";
import { forgetUserCache } from "../../online/server/src/store";

import type { GrantRow } from "../../online/server/src/agents/grants";
import type { Config } from "../../online/server/src/config";
import type { Sql } from "../../online/server/src/db";
import type { StateCtx } from "../../online/server/src/serverState";

const ORIGIN = "https://kurviq.test-origin.example";
const COOKIE_KEY = randomBytes(32).toString("base64");
const KEYS = { current: COOKIE_KEY };
const REDIRECT = "http://127.0.0.1:4567/cb";
const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);

const row = (over: Partial<GrantRow> = {}): GrantRow => ({
  id: randomUUID(),
  user_id: randomUUID(),
  pairing: "p",
  client: "c",
  client_name: "Claude Code",
  redirect_host: null,
  legacy: false,
  without_tab: false,
  refresh_seq: 0,
  refreshed_at: null,
  created_at: new Date("2026-12-12T10:00:00Z"),
  last_used: null,
  revoked_at: null,
  ...over,
});

describe("an agent as the agents dialog shows it", () => {
  it("may work without a tab only when the account allows it and the grant isn't legacy; the reason otherwise", () => {
    expect(agentOf(row(), { ok: true })).toMatchObject({ canWithoutTab: true, withoutTab: false, lastUsed: null, name: "Claude Code" });
    expect(agentOf(row(), { ok: true })).not.toHaveProperty("reason");
    expect(agentOf(row({ legacy: true, without_tab: true }), { ok: true })).toMatchObject({ canWithoutTab: false, withoutTab: false, reason: "legacy" });
    expect(agentOf(row(), { ok: false, reason: "no-consent" })).toMatchObject({ canWithoutTab: false, reason: "no-consent" });
    // legacy wins over the account's reason (allowing it again is the way)
    expect(agentOf(row({ legacy: true }), { ok: false, reason: "off" })).toMatchObject({ reason: "legacy" });
  });

  it("the SERVER_TAB switch: off for everyone, owner for the listed emails (case-insensitive), on for every consented account", async () => {
    const consented = (async () => [{ at: new Date(), version: "v" }]) as unknown as Sql;
    const notConsented = (async () => []) as unknown as Sql;
    const me = { id: randomUUID(), email: " Ann@Example.test " } as any;
    const ctx = (serverTab: string, sql = consented, owners: string[] = []) => ({ sql, config: { publicOrigin: ORIGIN, serverTab, serverTabOwners: owners } }) as any;
    expect(await accountAllows(ctx("off"), me)).toEqual({ ok: false, reason: "off" });
    expect(await accountAllows(ctx("owner"), me)).toEqual({ ok: false, reason: "not-owner" });
    expect(await accountAllows(ctx("owner", consented, ["ann@example.test"]), me)).toEqual({ ok: true });
    expect(await accountAllows(ctx("on", notConsented), me)).toEqual({ ok: false, reason: "no-consent" });
    expect(await accountAllows(ctx("on"), me)).toEqual({ ok: true });
  });

  it("names a legacy grant by the day it was exchanged", () => {
    expect(legacyName(new Date("2026-12-12T23:00:00Z"))).toBe("Agent (allowed before 2026-12-12)");
  });
});

// -----------------------------------------------------------------------------
// with a real Postgres
// -----------------------------------------------------------------------------

const BASE = process.env.KURVIQ_TEST_PG;
const MIGRATIONS = fileURLToPath(new URL("../../online/server/migrations", import.meta.url));

/** a response that keeps what is written */
const fakeResponse = () => {
  let body = "";
  let status = 0;
  const res = {
    headersSent: false,
    writeHead(code: number) {
      status = code;
      this.headersSent = true;
      return this;
    },
    setHeader() {},
    end(chunk?: string) {
      body += chunk ?? "";
    },
  };
  return { res, result: () => ({ status, body: body ? JSON.parse(body) : null }) };
};

const fakeRequest = (method: string, body?: unknown, headers: Record<string, string> = {}) =>
  Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, headers: { "content-type": "application/json", origin: ORIGIN, ...headers } });

describe.skipIf(!BASE)("agent grants in Postgres", () => {
  const dbName = `kurviq_grants_test_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let admin: Sql;
  let sql: Sql;
  let ctx: StateCtx;
  const tokenKeys = tokenKeysOf(randomBytes(32).toString("base64"));

  beforeAll(async () => {
    admin = connect(BASE!, 1);
    await admin.unsafe(`create database ${dbName}`);
    const url = new URL(BASE!);
    url.pathname = `/${dbName}`;
    sql = connect(url.toString(), 4);
    await migrate(sql, path.resolve(MIGRATIONS));
    ctx = { sql, config: { publicOrigin: ORIGIN, cookieKey: COOKIE_KEY, cookieKeyPrevious: null, build: "test" } as unknown as Config };
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin?.end();
  });

  const newUser = async (email = `u-${randomUUID()}@example.test`, consent = true) => {
    const [user] = await sql<{ id: string; email: string; sub: string }[]>`
      insert into users (google_sub, email, cloud_consent_at, cloud_consent_version) values (${`sub-${randomUUID()}`}, ${email}, ${consent ? new Date() : null}, ${consent ? "2026-12-11" : null}) returning id, email, google_sub as sub`;
    return user;
  };
  const cookieOf = async (userId: string) => `${sessionCookieName(ORIGIN)}=${await createSession(sql, tokenKeys, { userId, kind: "web", origin: null, refreshToken: "r", drive: false })}`;

  const post = (path: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

  /** register (named), open the consent page with `cookie`, approve with `key` (and the page's account), exchange */
  const signIn = async ({ cookie, key = b64url(randomBytes(24)), account }: { cookie?: string; key?: string; account?: string } = {}) => {
    const registered = await (await handleOAuth(post("/oauth/register", { redirect_uris: [REDIRECT], client_name: "Claude Code" }), ctx))!.json();
    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const url = new URL(`${ORIGIN}/oauth/authorize`);
    for (const [k, v] of Object.entries({ client_id: registered.client_id, redirect_uri: REDIRECT, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" })) {
      url.searchParams.set(k, v);
    }
    const page = await (await handleOAuth(new Request(url, { headers: cookie ? { Cookie: cookie } : {} }), ctx))!.text();
    const params = JSON.parse(page.match(/<script type="application\/json" id="params">([^]*?)<\/script>/)![1]);
    const approved = await handleOAuth(
      post("/oauth/approve", { client_id: registered.client_id, redirect_uri: REDIRECT, code_challenge: challenge, key, account: account ?? params.account }, { Origin: ORIGIN, ...(cookie ? { Cookie: cookie } : {}) }),
      ctx,
    );
    const answer = await approved!.json();
    if (!answer.redirect) {
      return { key, page, params, approved: answer, status: approved!.status, tokens: null, clientId: registered.client_id as string };
    }
    const code = new URL(answer.redirect).searchParams.get("code")!;
    const tokens = await (await handleOAuth(post("/oauth/token", { grant_type: "authorization_code", code, client_id: registered.client_id, redirect_uri: REDIRECT, code_verifier: verifier }), ctx))!.json();
    return { key, page, params, approved: answer, status: approved!.status, tokens, clientId: registered.client_id as string };
  };

  const access = (token: string) => bearerAccess(new Request(`${ORIGIN}/mcp`, { headers: { Authorization: `Bearer ${token}` } }), ctx, KEYS);
  const refresh = (refreshToken: string, clientId: string) =>
    handleOAuth(post("/oauth/token", { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }), ctx).then((res) => res!.json());

  it("a signed-in approval is a grant: the page names the account, tokens carry g and r, the grant ends them", async () => {
    const ann = await newUser();
    const cookie = await cookieOf(ann.id);
    const { page, params, tokens, key, clientId } = await signIn({ cookie });
    expect(page).toContain(ann.email);
    expect(params.account).toBe(ann.id);
    const claims = await unseal<any>(KEYS, tokens.access_token, "oauth-access");
    expect(claims).toMatchObject({ u: ann.id, g: expect.any(String) });
    expect(claims).not.toHaveProperty("r"); // the rotation counter is the refresh token's only
    expect(await unseal<any>(KEYS, tokens.refresh_token, "oauth-refresh")).toMatchObject({ g: claims.g, r: 0 });
    const [grant] = await grantsOf(sql, ann.id);
    expect(grant).toMatchObject({ id: claims.g, pairing: await pairingName(key), client_name: "Claude Code", redirect_host: null, legacy: false, without_tab: false });
    expect(await access(tokens.access_token)).toMatchObject({ pairing: grant.pairing, user: ann.id, grant: grant.id, withoutTab: false, legacy: false });
    // upload addresses carry the grant too
    expect(await uploadAccess(ctx, KEYS, await uploadToken(KEYS, (await access(tokens.access_token)) as any))).toMatchObject({ grant: grant.id });

    // rotation: r=0 → 1; r=0 again within the window → 1 again (parallel refresh); r=1 → 2
    const first = await refresh(tokens.refresh_token, clientId);
    expect((await unseal<any>(KEYS, first.refresh_token, "oauth-refresh")).r).toBe(1);
    const parallel = await refresh(tokens.refresh_token, clientId);
    expect((await unseal<any>(KEYS, parallel.refresh_token, "oauth-refresh")).r).toBe(1);
    const second = await refresh(first.refresh_token, clientId);
    expect((await unseal<any>(KEYS, second.refresh_token, "oauth-refresh")).r).toBe(2);
    // an old one after the window: refused
    expect(await rotateRefresh(sql, grant.id, 0, Date.now() + PARALLEL_REFRESH_MS + 1000)).toBeNull();
    expect(await rotateRefresh(sql, grant.id, Number.NaN)).toBeNull();

    // signed out in the dialog: every token of it is dead, a refresh too; approving again is a new grant
    const { res, result } = fakeResponse();
    const who = { ip: "10.0.0.1", user: { sub: ann.sub, email: ann.email, name: null, avatar: null, verified: true } };
    await handleAgentsApi({ ...ctx, config: { ...ctx.config, serverTab: "on" } } as any, who as any, fakeRequest("DELETE") as any, res as any, new URL(`${ORIGIN}/api/agents/${grant.id}`));
    expect(result().status).toBe(204);
    expect(await access(tokens.access_token)).toBe("invalid");
    expect((await refresh(second.refresh_token, clientId)).error).toBe("invalid_grant");
    const again = await signIn({ cookie, key });
    const [newer] = await grantsOf(sql, ann.id);
    expect(newer.id).not.toBe(grant.id);
    expect(await access(again.tokens.access_token)).toMatchObject({ grant: newer.id });
  });

  it("the Allow is bound to the account the page showed: another sign-in since is refused (409 account_changed)", async () => {
    const ann = await newUser();
    const bob = await newUser();
    const { status, approved } = await signIn({ cookie: await cookieOf(bob.id), account: ann.id });
    expect(status).toBe(409);
    expect(approved.error).toBe("account_changed");
    // shown signed out, approved signed in: refused too
    expect((await signIn({ cookie: await cookieOf(bob.id), account: "" })).status).toBe(409);
    expect(await grantsOf(sql, bob.id)).toEqual([]);
  });

  it("a browser's sign-out (tombstone) ends its grants for every account, signed-out tokens and new approvals too", async () => {
    const ann = await newUser();
    const bob = await newUser();
    const key = b64url(randomBytes(24));
    const forAnn = await signIn({ cookie: await cookieOf(ann.id), key });
    const forBob = await signIn({ cookie: await cookieOf(bob.id), key });
    const signedOut = await signIn({ key });
    expect(await access(signedOut.tokens.access_token)).toEqual({ pairing: await pairingName(key) });
    const pairing = await pairingName(key);
    const revoked = await revokePairing(sql, pairing);
    expect(revoked.revoked).toBe(2);
    expect([...revoked.users].sort((a, b) => a.localeCompare(b))).toEqual([ann.id, bob.id].sort((a, b) => a.localeCompare(b)));
    for (const tokens of [forAnn.tokens, forBob.tokens, signedOut.tokens]) {
      expect(await access(tokens.access_token)).toBe("invalid"); // NOSONAR S9382: three tokens, in order
    }
    // a bound token from before grants (no g) of that browser: refused too
    const legacy = await seal(KEYS, { p: pairing, c: "client", e: now() + 60, u: ann.id, ae: 0 }, "oauth-access");
    expect(await access(legacy)).toBe("invalid");
    // allowing again in that browser (same key) is refused: the key was replaced there
    expect((await signIn({ cookie: await cookieOf(ann.id), key })).tokens.error).toBe("invalid_grant");
    expect(await createGrant(sql, { user: ann.id, pairing, client: "c", name: "x", redirectHost: null })).toBeNull();
  });

  it("a bound refresh token from before grants becomes one legacy grant (once), never without a tab", async () => {
    const ann = await newUser();
    const pairing = await pairingName(b64url(randomBytes(24)));
    const { clientId } = await signIn();
    const clientTag = createHash("sha256").update(`kurviq-client:${clientId}`).digest("hex").slice(0, 32);
    const old = await seal(KEYS, { p: pairing, c: clientTag, e: now() + 600, u: ann.id, ae: 0 }, "oauth-refresh");
    const fresh = await refresh(old, clientId);
    const claims = await unseal<any>(KEYS, fresh.access_token, "oauth-access");
    expect(claims).toMatchObject({ p: pairing, u: ann.id, g: expect.any(String) });
    const [grant] = await grantsOf(sql, ann.id);
    expect(grant).toMatchObject({ id: claims.g, legacy: true, client_name: "Claude Code" });
    // a parallel refresh with the same old token: the same grant
    expect((await unseal<any>(KEYS, (await refresh(old, clientId)).access_token, "oauth-access")).g).toBe(grant.id);
    // later: refused (the old token was exchanged)
    expect(await exchangeLegacy(sql, { user: ann.id, pairing, client: clientTag, name: "" }, Date.now() + PARALLEL_REFRESH_MS + 1000)).toBeNull();
    // never without a tab
    expect(await setWithoutTab(sql, ann.id, grant.id, true)).toBeNull();
    expect(await access(fresh.access_token)).toMatchObject({ legacy: true, withoutTab: false });
    // signed out: the old (no g) token of that client is refused too
    await sql`update agent_grants set revoked_at = now() where id = ${grant.id}`;
    expect(await legacyRefused(sql, { p: pairing, u: ann.id, c: clientTag })).toBe(true);
    expect((await refresh(old, clientId)).error).toBe("invalid_grant");
  });

  it("a grant's tokens end with sign out everywhere (agent_epoch), revokeAllOf and the account's deletion", async () => {
    const ann = await newUser();
    const { tokens } = await signIn({ cookie: await cookieOf(ann.id) });
    const [grant] = await grantsOf(sql, ann.id);
    const claims = { g: grant.id, u: ann.id, ae: 0, p: grant.pairing };
    expect(await liveGrant(sql, claims)).toMatchObject({ id: grant.id });
    expect(await liveGrant(sql, { ...claims, ae: 1 })).toBeNull();
    expect(await liveGrant(sql, { ...claims, p: "other" })).toBeNull();
    expect(await liveGrant(sql, { ...claims, g: "not-a-uuid" })).toBeNull();
    await sql`update users set agent_epoch = 1 where id = ${ann.id}`;
    expect(await access(tokens.access_token)).toBe("invalid");
    await sql`update users set agent_epoch = 0 where id = ${ann.id}`;
    expect(await revokeAllOf(sql, ann.id)).toBe(1);
    expect(await access(tokens.access_token)).toBe("invalid");
  });

  it("the server tab's account: consent, a live sign-in and a grant allowed without a tab (not legacy, not revoked)", async () => {
    const ann = await newUser("ann-st@example.test");
    const pairing = await pairingName(b64url(randomBytes(24)));
    const grant = (await createGrant(sql, { user: ann.id, pairing, client: "c", name: "Codex", redirectHost: "agent.example" }))!;
    expect(await serverTabAccount(sql, ann.id)).toBeNull();
    await setWithoutTab(sql, ann.id, grant.id, true);
    expect(await hasWithoutTab(sql, ann.id)).toBe(true);
    expect(await serverTabAccount(sql, ann.id)).toBeNull(); // no sign-in yet
    await cookieOf(ann.id);
    expect(await serverTabAccount(sql, ann.id)).toMatchObject({ id: ann.id, email: "ann-st@example.test" });
    expect(await serverTabAccount(sql, ann.id, Date.now() + 31 * 86_400_000)).toBeNull(); // not used for 30 days
    await sql`update users set cloud_consent_at = null where id = ${ann.id}`;
    expect(await serverTabAccount(sql, ann.id)).toBeNull();
    await sql`update users set cloud_consent_at = now() where id = ${ann.id}`;
    await revokePairing(sql, pairing);
    expect(await serverTabAccount(sql, ann.id)).toBeNull();
    expect(await serverTabAccount(sql, "nope")).toBeNull();
  });

  it("retention deletes grants revoked or unused for 90 days and tombstones after 180; the export lists the account's agents", async () => {
    const ann = await newUser();
    const at = (days: number) => new Date(Date.now() - days * 86_400_000);
    const make = async (name: string) => (await createGrant(sql, { user: ann.id, pairing: `p-${randomUUID()}`, client: "c", name, redirectHost: "agent.example" }))!;
    const fresh = await make("Fresh");
    const unused = await make("Unused");
    const revokedLong = await make("Revoked long ago");
    const refreshed = await make("Refreshed lately");
    await sql`update agent_grants set created_at = ${at(GRANT_KEPT_DAYS + 1)}, last_used = ${at(GRANT_KEPT_DAYS + 1)} where id = ${unused.id}`;
    await sql`update agent_grants set revoked_at = ${at(GRANT_KEPT_DAYS + 1)} where id = ${revokedLong.id}`;
    await sql`update agent_grants set created_at = ${at(GRANT_KEPT_DAYS + 5)}, refreshed_at = ${at(1)} where id = ${refreshed.id}`;
    await sql`insert into revoked_pairings (pairing, revoked_at) values ('old-tomb', ${at(TOMBSTONE_KEPT_DAYS + 1)}), ('new-tomb', ${at(1)})`;
    const exported = await exportGrants(sql, ann.id);
    expect(exported.map((grant) => grant.name).sort((a, b) => a.localeCompare(b))).toEqual(["Fresh", "Refreshed lately", "Revoked long ago", "Unused"]);
    expect(exported.find((grant) => grant.name === "Fresh")).toEqual({ name: "Fresh", from: "agent.example", legacy: false, withoutTab: false, approvedAt: fresh.created_at.toISOString(), lastUsed: null, signedOutAt: null });
    await pruneGrants(sql);
    const left = (await sql<{ id: string }[]>`select id from agent_grants where user_id = ${ann.id}`).map((r) => r.id);
    expect(left.sort((a, b) => a.localeCompare(b))).toEqual([fresh.id, refreshed.id].sort((a, b) => a.localeCompare(b)));
    const tombs = (await sql<{ pairing: string }[]>`select pairing from revoked_pairings where pairing in ('old-tomb', 'new-tomb')`).map((r) => r.pairing);
    expect(tombs).toEqual(["new-tomb"]);
  });

  describe("the agents API", () => {
    const ctxWith = (serverTab: "off" | "owner" | "on", extra: Record<string, unknown> = {}) => ({ ...ctx, config: { ...ctx.config, serverTab, serverTabOwners: [] }, ...extra }) as any;
    const identity = (user: { sub: string; email: string } | null, more: Record<string, unknown> = {}) =>
      ({ ip: `10.0.0.${Math.floor(Math.random() * 250)}`, user: user ? { sub: user.sub, email: user.email, name: null, avatar: null, verified: true, ...more } : null }) as any;
    const call = async (c: any, who: any, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
      const { res, result } = fakeResponse();
      try {
        const handled = await handleAgentsApi(c, who, fakeRequest(method, body, headers) as any, res as any, new URL(`${ORIGIN}${route}`));
        return { handled, ...result() };
      } catch (error: any) {
        return { handled: true, status: error.status as number, body: { error: error.message, ...error.extra } };
      }
    };
    const account = async (consent = true) => {
      forgetUserCache();
      const user = { sub: `sub-${randomUUID()}`, email: `a-${randomUUID()}@example.test` };
      const [made] = await sql<{ id: string }[]>`
        insert into users (google_sub, email, cloud_consent_at) values (${user.sub}, ${user.email}, ${consent ? new Date() : null}) returning id`;
      return { ...user, id: made.id };
    };

    it("lists, switches and signs out only the account's own agents; rechecks its server tab", async () => {
      const ann = await account();
      const bob = await account();
      const annGrant = (await createGrant(sql, { user: ann.id, pairing: "pa", client: "c", name: "Claude Code", redirectHost: null }))!;
      const bobGrant = (await createGrant(sql, { user: bob.id, pairing: "pb", client: "c", name: "Codex", redirectHost: null }))!;
      const rechecked: string[] = [];
      const c = ctxWith("on", { recheck: async (id: string) => void rechecked.push(id) });
      const listed = await call(c, identity(ann), "GET", "/api/agents");
      expect(listed.status).toBe(200);
      expect(listed.body).toMatchObject({ serverTab: "on", allowed: true, agents: [{ id: annGrant.id, name: "Claude Code", canWithoutTab: true, withoutTab: false }] });
      expect(listed.body.agents).toHaveLength(1);
      // on, then off (the off rechecks the account's server tab)
      expect((await call(c, identity(ann), "PATCH", `/api/agents/${annGrant.id}`, { withoutTab: true })).body).toMatchObject({ id: annGrant.id, withoutTab: true });
      expect(rechecked).toEqual([]);
      expect((await call(c, identity(ann), "PATCH", `/api/agents/${annGrant.id}`, { withoutTab: false })).body).toMatchObject({ withoutTab: false });
      expect(rechecked).toEqual([ann.id]);
      // another account's agent: as unknown
      expect((await call(c, identity(ann), "PATCH", `/api/agents/${bobGrant.id}`, { withoutTab: true })).status).toBe(404);
      expect((await call(c, identity(ann), "DELETE", `/api/agents/${bobGrant.id}`)).status).toBe(404);
      expect((await call(c, identity(ann), "DELETE", "/api/agents/not-a-uuid")).status).toBe(404);
      // strict body
      expect((await call(c, identity(ann), "PATCH", `/api/agents/${annGrant.id}`, { withoutTab: "yes" })).status).toBe(400);
      expect((await call(c, identity(ann), "PATCH", `/api/agents/${annGrant.id}`, { withoutTab: true, more: 1 })).status).toBe(400);
      // sign one out
      expect((await call(c, identity(ann), "DELETE", `/api/agents/${annGrant.id}`)).status).toBe(204);
      expect((await call(c, identity(ann), "GET", "/api/agents")).body.agents).toEqual([]);
      expect((await grantsOf(sql, bob.id)).map((g) => g.id)).toEqual([bobGrant.id]);
      // not this route: not handled
      expect((await call(c, identity(ann), "GET", "/api/agentsx")).handled).toBe(false);
    });

    it("refuses without a tab when the switch is off, the account is not an owner or has no consent, or the agent is legacy (409 + reason)", async () => {
      const ann = await account(false);
      const grant = (await createGrant(sql, { user: ann.id, pairing: "pc", client: "c", name: "A", redirectHost: null }))!;
      const legacy = (await exchangeLegacy(sql, { user: ann.id, pairing: "pd", client: "c", name: "" }))!;
      const patch = (c: any, id: string) => call(c, identity(ann), "PATCH", `/api/agents/${id}`, { withoutTab: true });
      expect(await patch(ctxWith("off"), grant.id)).toMatchObject({ status: 409, body: { reason: "off" } });
      expect(await patch(ctxWith("owner"), grant.id)).toMatchObject({ status: 409, body: { reason: "not-owner" } });
      expect(await patch(ctxWith("on"), grant.id)).toMatchObject({ status: 409, body: { reason: "no-consent" } });
      await sql`update users set cloud_consent_at = now() where id = ${ann.id}`;
      expect(await patch(ctxWith("on"), legacy.id)).toMatchObject({ status: 409, body: { reason: "legacy" } });
      expect(await patch(ctxWith("on"), grant.id)).toMatchObject({ status: 200, body: { withoutTab: true } });
      // turning it off is always possible
      expect((await call(ctxWith("off"), identity(ann), "PATCH", `/api/agents/${grant.id}`, { withoutTab: false })).status).toBe(200);
    });

    it("revoke-key needs no account, takes only a browser key, closes the pairing's sockets and rechecks every account touched", async () => {
      const ann = await account();
      const key = b64url(randomBytes(24));
      const pairing = await pairingName(key);
      await createGrant(sql, { user: ann.id, pairing, client: "c", name: "A", redirectHost: null });
      const closed: string[] = [];
      const rechecked: string[] = [];
      const c = ctxWith("on", { closePairing: (p: string) => void closed.push(p), recheck: async (id: string) => void rechecked.push(id) });
      expect((await call(c, identity(null), "POST", "/api/agents/revoke-key", { key: "short" })).status).toBe(400);
      expect((await call(c, identity(null), "POST", "/api/agents/revoke-key", { key, more: 1 })).status).toBe(400);
      expect((await call(c, identity(null), "GET", "/api/agents/revoke-key")).status).toBe(405);
      const done = await call(c, identity(null), "POST", "/api/agents/revoke-key", { key });
      expect(done).toMatchObject({ status: 200, body: { revoked: 1 } });
      expect(closed).toEqual([pairing]);
      expect(rechecked).toEqual([ann.id]);
      // again: nothing left, still 200
      expect((await call(c, identity(null), "POST", "/api/agents/revoke-key", { key })).body).toEqual({ revoked: 0 });
    });

    it("only from Kurviq's own pages (Sec-Fetch-Site; the Worker checks Origin), never for a server tab, and the list needs an account", async () => {
      const ann = await account();
      const c = ctxWith("on");
      expect((await call(c, identity(ann), "DELETE", `/api/agents/${randomUUID()}`, undefined, { "sec-fetch-site": "cross-site" })).status).toBe(403);
      expect((await call(c, identity(ann), "POST", "/api/agents/revoke-key", { key: "x".repeat(32) }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
      expect((await call(c, identity(ann, { kind: "server", sid: "a".repeat(64) }), "GET", "/api/agents")).status).toBe(403);
      expect((await call(c, identity(null), "GET", "/api/agents")).status).toBe(401);
    });
  });
});
