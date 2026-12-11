// Sign out everywhere (online/worker/sceneRoutes.ts, account.ts, auth.ts):
// Kurviq is revoked at Google within the request (a few tries), and the
// refresh token is never kept for a later try, not even sealed. If Google
// can't be reached, the person is told how to remove Kurviq's access.
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));

import { AccountGuard } from "../../online/worker/account";
import { accountEpochOf, forgetAccountEpochs, noteAccountEpoch, revokeAtGoogleNow, seal, sealLocalSession } from "../../online/worker/auth";
import { bearerGrant, handleOAuth, uploadPairing, uploadToken } from "../../online/worker/oauth";
import { GOOGLE_PERMISSIONS_URL, handleSceneRoutes, logoutAllAnswer } from "../../online/worker/sceneRoutes";

const key = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
const authEnv = () => ({ GOOGLE_CLIENT_SECRET: "secret", COOKIE_KEY: key() });

/** Google's revoke endpoint: answers in turn (a status, or "down" for a network error) */
const google = (...answers: (number | "down")[]) => {
  const calls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init: any) => {
    calls.push(String(init?.body ?? ""));
    const next = answers.length > 1 ? answers.shift()! : answers[0];
    if (next === "down") {
      throw new TypeError("fetch failed");
    }
    return new Response("", { status: next });
  });
  return calls;
};

/** the account guard's SQLite (ctx.storage) on node:sqlite */
const fakeAccountCtx = (db = new DatabaseSync(":memory:")) => {
  let alarm: number | null = null;
  return {
    db,
    ctx: {
      storage: {
        sql: {
          exec: (query: string, ...bindings: unknown[]) => {
            if (/;\s*\S/.test(query)) {
              db.exec(query); // several statements (the schema)
              return { toArray: () => [] };
            }
            const rows = db.prepare(query).all(...(bindings as any[]));
            return { toArray: () => rows };
          },
        },
        transactionSync: (run: () => void) => run(),
        getAlarm: async () => alarm,
        setAlarm: async (at: number) => {
          alarm = at;
        },
      },
    },
  };
};

const metaKeys = (db: DatabaseSync) => (db.prepare("SELECT k FROM meta ORDER BY k").all() as any[]).map((row) => String(row.k));

afterEach(() => {
  vi.restoreAllMocks();
  forgetAccountEpochs();
});

describe("the revocation at Google", () => {
  it("is tried again within the request when Google doesn't answer", async () => {
    const calls = google("down", 503, 200);
    expect(await revokeAtGoogleNow(authEnv(), "refresh-1", [0, 0])).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain("token=refresh-1");
  });

  it("an already revoked token counts as revoked", async () => {
    const calls = google(400);
    expect(await revokeAtGoogleNow(authEnv(), "refresh-1", [0, 0])).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("gives up after the last try (nothing is kept for later)", async () => {
    const calls = google("down");
    expect(await revokeAtGoogleNow(authEnv(), "refresh-1", [0, 0])).toBe(false);
    expect(calls).toHaveLength(3);
  });
});

describe("the answer of sign out everywhere", () => {
  it("says plainly what to do when Google couldn't be reached", () => {
    const failed = logoutAllAnswer(false);
    expect(failed).toMatchObject({ ok: false, revokedAtGoogle: false, removeAccess: GOOGLE_PERMISSIONS_URL });
    expect(failed.message).toContain("Google couldn't be reached");
    expect(failed.message).toContain("https://myaccount.google.com/permissions");
    expect(logoutAllAnswer(true)).toEqual({ ok: true, revokedAtGoogle: true });
  });
});

describe("the account guard", () => {
  it("never stores a token, even if one is sent", async () => {
    const fake = fakeAccountCtx();
    const guard = new AccountGuard(fake.ctx as any, {} as any);
    const res = await guard.fetch(
      new Request("https://account/logout-all", { method: "POST", body: JSON.stringify({ sub: "sub-1", retryRevoke: "kid.1.iv.sealed" }) }),
    );
    expect(res.status).toBe(200);
    expect(metaKeys(fake.db)).toEqual(["epoch", "sub"]);
    expect(JSON.stringify(fake.db.prepare("SELECT * FROM meta").all())).not.toContain("sealed");
  });

  it("drops a sealed token an older version kept for a later revocation (migration)", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID");
    db.prepare("INSERT INTO meta (k, v) VALUES ('revoke', 'kid.1.iv.sealed'), ('epoch', '5'), ('sub', 'sub-1')").run();
    const fake = fakeAccountCtx(db);
    const guard = new AccountGuard(fake.ctx as any, {} as any);
    expect(metaKeys(db)).toEqual(["epoch", "sub"]);
    expect(await (await guard.fetch(new Request("https://account/epoch"))).json()).toEqual({ epoch: 5 });
  });

  it("drops the retired live sync's scene lists and revocations (migration); the epoch stays", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
      CREATE TABLE scenes (id TEXT PRIMARY KEY, at INTEGER) WITHOUT ROWID;
      CREATE TABLE connected (id TEXT PRIMARY KEY, at INTEGER) WITHOUT ROWID;
      CREATE TABLE revocations (id TEXT PRIMARY KEY, epoch INTEGER) WITHOUT ROWID;
    `);
    db.prepare("INSERT INTO meta (k, v) VALUES ('epoch', '9'), ('sub', 'sub-1')").run();
    db.prepare("INSERT INTO scenes (id, at) VALUES ('file-0123456789', 1)").run();
    db.prepare("INSERT INTO revocations (id, epoch) VALUES ('file-0123456789', 9)").run();
    const fake = fakeAccountCtx(db);
    const guard = new AccountGuard(fake.ctx as any, {} as any);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as any[]).map((row) => String(row.name));
    expect(tables).toEqual(["meta"]);
    expect(await (await guard.fetch(new Request("https://account/epoch"))).json()).toEqual({ epoch: 9 });
    expect((await guard.fetch(new Request("https://account/scenes-list", { method: "POST", body: "{}" }))).status).toBe(404);
  });

  it("raises the epoch on each sign out everywhere and lets it run out after 400 days", async () => {
    const fake = fakeAccountCtx();
    const guard = new AccountGuard(fake.ctx as any, {} as any);
    const first = (await (await guard.fetch(new Request("https://account/logout-all", { method: "POST", body: JSON.stringify({ sub: "sub-1" }) }))).json()) as any;
    const second = (await (await guard.fetch(new Request("https://account/logout-all", { method: "POST", body: JSON.stringify({ sub: "sub-1" }) }))).json()) as any;
    expect(second.epoch).toBeGreaterThan(first.epoch);
    expect(await fake.ctx.storage.getAlarm()).toBe(first.epoch + 400 * 24 * 3_600_000);
    vi.spyOn(Date, "now").mockReturnValue(second.epoch + 401 * 24 * 3_600_000);
    await guard.alarm();
    expect(metaKeys(fake.db)).toEqual([]);
  });
});

describe("POST /auth/logout-all", () => {
  const route = async (googleAnswers: (number | "down")[]) => {
    const env: any = authEnv();
    const toAccount: any[] = [];
    env.ACCOUNT = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (_url: string, init: any) => {
          toAccount.push(JSON.parse(init.body));
          return Response.json({ epoch: 7 });
        },
      }),
    };
    env.RELAY = {};
    const session = await sealLocalSession(env, {
      a: "access",
      ae: Date.now() + 3_600_000,
      r: "refresh-secret",
      user: { email: "a@example.test", name: "A" } as any,
      drive: true,
      sub: "sub-1",
      iat: 1,
    });
    const calls = google(...googleAnswers);
    const res = (await handleSceneRoutes(
      new Request("https://kurviq.com/auth/logout-all", {
        method: "POST",
        headers: { Origin: "http://draw.test", "Content-Type": "application/json" },
        body: JSON.stringify({ session }),
      }),
      env,
    ))!;
    return { res, body: await res.json(), toAccount, calls };
  };

  it("Google unreachable: signed out everywhere anyway, told how to remove the access, the token not passed on", async () => {
    const { res, body, toAccount, calls } = await route(["down"]);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(3);
    expect(body).toMatchObject({ ok: false, revokedAtGoogle: false, removeAccess: GOOGLE_PERMISSIONS_URL });
    expect(toAccount).toEqual([{ sub: "sub-1" }]);
    expect(JSON.stringify(toAccount)).not.toContain("refresh-secret");
  });

  it("Google answers: revoked, no further note", async () => {
    const { body, toAccount, calls } = await route([200]);
    expect(calls).toHaveLength(1);
    expect(body).toEqual({ ok: true, revokedAtGoogle: true });
    expect(toAccount).toEqual([{ sub: "sub-1" }]);
  });
});

/** the account guard's /epoch: answers in turn (an epoch, or an error to throw) */
const guardOf = (...answers: (number | Error)[]) => {
  const asked: string[] = [];
  return {
    asked,
    ns: {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        fetch: async (url: string) => {
          if (String(url).endsWith("/logout-all")) {
            return Response.json({ epoch: Number(answers[0]) });
          }
          asked.push(name);
          const next = answers.length > 1 ? answers.shift()! : answers[0];
          if (next instanceof Error) {
            throw next;
          }
          return Response.json({ epoch: next });
        },
      }),
    },
  };
};

const retryable = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { retryable: true, ...extra });

describe("the account guard's epoch, asked", () => {
  it("tries again after a transient error of the object, with a fresh stub", async () => {
    const guard = guardOf(retryable("Network connection lost."), 42);
    expect(await accountEpochOf({ ...authEnv(), ACCOUNT: guard.ns } as any, "sub-1", undefined, [0, 0])).toBe(42);
    expect(guard.asked).toEqual(["sub-1", "sub-1"]);
  });

  it("gives up on a real failure at once, and after the last transient one (null: callers fail closed)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const real = guardOf(new Error("boom"), 1);
    expect(await accountEpochOf({ ...authEnv(), ACCOUNT: real.ns } as any, "sub-1", undefined, [0, 0])).toBeNull();
    expect(real.asked).toHaveLength(1);
    const overloaded = guardOf(retryable("Durable Object is overloaded.", { overloaded: true }), 1);
    expect(await accountEpochOf({ ...authEnv(), ACCOUNT: overloaded.ns } as any, "sub-1", undefined, [0, 0])).toBeNull();
    expect(overloaded.asked).toHaveLength(1);
    const flaky = guardOf(retryable("reset"));
    expect(await accountEpochOf({ ...authEnv(), ACCOUNT: flaky.ns } as any, "sub-1", undefined, [0, 0])).toBeNull();
    expect(flaky.asked).toHaveLength(3);
  });
});

describe("agents' tokens and sign out everywhere (SERVER_STATE off)", () => {
  const ORIGIN = "https://kurviq.com";
  const REDIRECT = "http://localhost:1234/callback";
  const verifier = "v".repeat(50);

  const pairings = () => ({
    idFromName: (name: string) => name,
    get: () => ({ fetch: async () => new Response(null, { status: 200 }) }),
  });

  /** an agent allowed by a browser signed in at `iat` (or signed out: iat null); its tokens */
  const allow = async (env: any, iat: number | null) => {
    const call = (path: string, init: RequestInit) => handleOAuth(new Request(`${ORIGIN}${path}`, init), env).then((res) => res!);
    const registered = await (await call("/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: [REDIRECT] }) })).json();
    const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
    const cookie =
      iat === null
        ? {}
        : {
            Cookie: `kq_google=${await seal(env, { a: "a", ae: Date.now() + 3_600_000, r: "r", user: { email: "a@example.test" }, drive: true, sub: "sub-1", iat }, "kq_google")}`,
          };
    const approved = await (
      await call("/oauth/approve", {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json", ...cookie },
        body: JSON.stringify({ client_id: registered.client_id, redirect_uri: REDIRECT, key: "k".repeat(32), code_challenge: challenge }),
      })
    ).json();
    const code = new URL(approved.redirect).searchParams.get("code")!;
    const form = (params: Record<string, string>) => ({
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
    const tokens = await call("/oauth/token", form({ grant_type: "authorization_code", code, client_id: registered.client_id, redirect_uri: REDIRECT, code_verifier: verifier }));
    const body = await tokens.json();
    const refresh = (token = body.refresh_token) => call("/oauth/token", form({ grant_type: "refresh_token", refresh_token: token, client_id: registered.client_id }));
    return { status: tokens.status, access: body.access_token as string, refresh };
  };

  const bearer = (token: string) => new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });

  it("ends the tokens of an agent allowed by a signed-in browser, refresh and upload address included", async () => {
    const guard = guardOf(0);
    const env: any = { ...authEnv(), PAIRING: pairings(), ACCOUNT: guard.ns };
    const agent = await allow(env, 1_000);
    expect(agent.status).toBe(200);
    const grant = await bearerGrant(bearer(agent.access), env);
    expect(grant).toMatchObject({ p: expect.any(String), s: "sub-1", i: 1_000 });
    const upload = await uploadToken(env, grant as any);
    expect(await uploadPairing(env, upload)).toEqual({ pairing: (grant as any).p });
    const refreshed = await agent.refresh();
    expect(refreshed.status).toBe(200);
    const next = await refreshed.json();

    // sign out everywhere (this isolate notes the new epoch at once)
    noteAccountEpoch("sub-1", 2_000);
    expect(await bearerGrant(bearer(agent.access), env)).toBe("invalid");
    expect(await bearerGrant(bearer(next.access_token), env)).toBe("invalid");
    expect(await uploadPairing(env, upload)).toBeNull();
    const refused = await agent.refresh(next.refresh_token);
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toBe("invalid_grant");
  });

  it("a browser signed in after the sign out everywhere allows agents again", async () => {
    const env: any = { ...authEnv(), PAIRING: pairings(), ACCOUNT: guardOf(2_000).ns };
    const agent = await allow(env, 3_000);
    expect(await bearerGrant(bearer(agent.access), env)).toMatchObject({ s: "sub-1" });
  });

  it("a code allowed by a session that sign out everywhere ended gives no tokens", async () => {
    const env: any = { ...authEnv(), PAIRING: pairings(), ACCOUNT: guardOf(2_000).ns };
    const agent = await allow(env, 1_000);
    expect(agent.status).toBe(400);
  });

  it("an agent allowed signed out is bound to no account and never asks the guard", async () => {
    const guard = guardOf(new Error("guard down"));
    const env: any = { ...authEnv(), PAIRING: pairings(), ACCOUNT: guard.ns };
    const agent = await allow(env, null);
    const grant = await bearerGrant(bearer(agent.access), env);
    expect(grant).toEqual({ p: expect.any(String) });
    expect((await agent.refresh()).status).toBe(200);
    expect(guard.asked).toEqual([]);
  });

  it("the guard can't be asked: 'unknown' and 503, never 'signed out'", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const env: any = { ...authEnv(), PAIRING: pairings(), ACCOUNT: guardOf(0).ns };
    const agent = await allow(env, 1_000);
    forgetAccountEpochs();
    env.ACCOUNT = guardOf(new Error("guard down")).ns;
    expect(await bearerGrant(bearer(agent.access), env)).toBe("unknown");
    const refresh = await agent.refresh();
    expect(refresh.status).toBe(503);
  });

  it("asks the guard once per few seconds per account (cached in the isolate)", async () => {
    const guard = guardOf(0);
    const env: any = { ...authEnv(), PAIRING: pairings(), ACCOUNT: guard.ns };
    const agent = await allow(env, 1_000);
    const before = guard.asked.length;
    for (let i = 0; i < 5; i++) {
      expect(await bearerGrant(bearer(agent.access), env)).toMatchObject({ s: "sub-1" });
    }
    expect(guard.asked.length - before).toBe(0);
    const later = Date.now() + 6_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    await bearerGrant(bearer(agent.access), env);
    expect(guard.asked.length - before).toBe(1);
  });
});
