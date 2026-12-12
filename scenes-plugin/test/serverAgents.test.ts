// Agents on the server (phase 6, online/server/src/agents): the pairing hub
// (tabs, commands, answers, timeouts), the agent sign-in (sealed like the
// Worker's, bound to the account that allowed it: sign out everywhere ends
// it), the MCP routes and the uploads. The redeemed codes also against a real
// Postgres when KURVIQ_TEST_PG is set (a scratch database is made and dropped):
//   KURVIQ_TEST_PG=postgres://kurviq@127.0.0.1:55432/postgres
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { connect, migrate } from "../../online/server/src/db";
import { readFile, setWidgetSource } from "../../online/server/src/agents/fsShim";
import { boundedBody, handleMcpRoute, imageType, MAX_MCP_BODY, toolCalls } from "../../online/server/src/agents/mcp";
import { MCP_TOOLS, mcpToolOf } from "../../online/server/src/agents/mcpTools";
import { bearerAccess, boundValid, handleOAuth, pairingName, redeemCode, redirectMatches, scriptJson, uploadAccess, uploadToken } from "../../online/server/src/agents/oauth";
import { MAX_SOCKETS, MAX_SOCKETS_PER_IP, MAX_TABS, PairingHub, SocketCaps } from "../../online/server/src/agents/pairing";
import { seal, unseal } from "../../online/server/src/sealCompat";
import { seal as workerSeal, unseal as workerUnseal } from "../../online/worker/auth";

import type { Config } from "../../online/server/src/config";
import type { Sql } from "../../online/server/src/db";
import type { StateCtx } from "../../online/server/src/serverState";

const ORIGIN = "https://kurviq.test-origin.example";
const COOKIE_KEY = randomBytes(32).toString("base64");
const KEYS = { current: COOKIE_KEY };

// ---------------------------------------------------------------------------
// a fake socket and a fake database
// ---------------------------------------------------------------------------

class FakeSocket {
  readyState = 1;
  readonly sent: string[] = [];
  closedWith: number | null = null;
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number) {
    this.closedWith = code ?? 1000;
    this.readyState = 3;
  }
  /** the commands this socket got */
  commands() {
    return this.sent.filter((text) => text.startsWith("{")).map((text) => JSON.parse(text)).filter((message) => message.type === "command");
  }
}

/** the users (id -> agent_epoch, deleted) and the redeemed codes a fake `sql` answers from */
const fakeSql = () => {
  const users = new Map<string, { epoch: number; deleted?: boolean }>();
  const codes = new Set<string>();
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    if (text.includes("from users")) {
      const user = users.get(String(values[0]));
      return user && !user.deleted ? [{ agent_epoch: user.epoch }] : [];
    }
    if (text.includes("insert into oauth_codes_used")) {
      const id = String(values[0]);
      if (codes.has(id)) {
        return [];
      }
      codes.add(id);
      return [{ code_id: id }];
    }
    return [];
  }) as unknown as Sql;
  return { sql, users, codes };
};

const ctxOf = (sql: Sql, cookieKey: string | null = COOKIE_KEY): StateCtx => ({
  sql,
  config: { publicOrigin: ORIGIN, cookieKey, cookieKeyPrevious: null, build: "test-build" } as unknown as Config,
});

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------------------
// the pairing hub
// ---------------------------------------------------------------------------

describe("the pairing hub", () => {
  const command = (hub: PairingHub, name: string, body: unknown) =>
    hub.fetch({ pairing: name }, "/api/app/command", { method: "POST", body: JSON.stringify(body) }).then(async (res) => ({ status: res.status, body: await res.json() }));

  it("commands carry the app's build as the Worker sent it, never the server's own; none known yet: no build, never refused as outdated", async () => {
    const hub = new PairingHub({ appUrl: ORIGIN });
    const socket = new FakeSocket();
    const tab = hub.attach("p", socket, "t", null);
    tab.message(JSON.stringify({ type: "state", state: { visible: true, focusedAt: 1 } }));
    void command(hub, "p", { type: "status" });
    await Promise.resolve();
    expect(socket.commands()[0]).not.toHaveProperty("build");
    hub.noteAppBuild("not a build");
    hub.noteAppBuild(null);
    void command(hub, "p", { type: "status" });
    await Promise.resolve();
    expect(socket.commands()[1]).not.toHaveProperty("build");
    hub.noteAppBuild("3819461dee31");
    void command(hub, "p", { type: "status" });
    await Promise.resolve();
    expect(socket.commands()[2]).toMatchObject({ build: "3819461dee31" });
  });

  it("sends a command to the visible, most recently focused tab and takes only its answer", async () => {
    const hub = new PairingHub({ appUrl: ORIGIN });
    hub.noteAppBuild("b1b1b1b1b1b1");
    const back = new FakeSocket();
    const front = new FakeSocket();
    const a = hub.attach("p", back, "back", null);
    const b = hub.attach("p", front, "front", null);
    a.message(JSON.stringify({ type: "state", state: { visible: false, focusedAt: 5 } }));
    b.message(JSON.stringify({ type: "state", state: { visible: true, focusedAt: 1, current: "S" } }));
    const pending = command(hub, "p", { type: "status" });
    await Promise.resolve();
    expect(back.commands()).toHaveLength(0);
    const [sent] = front.commands();
    expect(sent).toMatchObject({ type: "command", command: { type: "status" }, build: "b1b1b1b1b1b1" });
    // another tab can't answer it
    a.message(JSON.stringify({ type: "result", id: sent.id, ok: true, result: "forged" }));
    b.message(JSON.stringify({ type: "result", id: sent.id, ok: true, result: { fine: true } }));
    expect(await pending).toEqual({ status: 200, body: { ok: true, result: { fine: true } } });
    const state = await (await hub.fetch({ pairing: "p" }, "/api/app/state")).json();
    expect(state).toMatchObject({ connected: true, tabs: 2, activeTab: "front", current: "S" });
  });

  it("prefers the tab showing the target scene", async () => {
    const hub = new PairingHub({ appUrl: ORIGIN });
    const one = new FakeSocket();
    const two = new FakeSocket();
    hub.attach("p", one, "one", null).message(JSON.stringify({ type: "state", state: { visible: true, focusedAt: 9, current: "A" } }));
    hub.attach("p", two, "two", null).message(JSON.stringify({ type: "state", state: { visible: false, current: "B" } }));
    void command(hub, "p", { type: "scene-edit", targetScene: "B" });
    await Promise.resolve();
    expect(two.commands()).toHaveLength(1);
    expect(one.commands()).toHaveLength(0);
  });

  it("answers 409 without a tab, 504 when the tab doesn't answer, 422 when it fails", async () => {
    const hub = new PairingHub({ appUrl: ORIGIN, timeoutOf: () => 20 });
    const none = await command(hub, "p", { type: "status" });
    expect(none.status).toBe(409);
    expect(none.body.error).toMatch(/not open in the user's browser/);
    const ws = new FakeSocket();
    const tab = hub.attach("p", ws, "t", null);
    expect((await command(hub, "p", { type: "status" })).status).toBe(504);
    const failing = command(hub, "p", { type: "render" });
    await Promise.resolve();
    tab.message(JSON.stringify({ type: "result", id: ws.commands().at(-1).id, ok: false, error: "no such scene" }));
    expect(await failing).toEqual({ status: 422, body: { error: "no such scene" } });
  });

  it("a tab closing ends its commands at once (409)", async () => {
    const hub = new PairingHub({ appUrl: ORIGIN });
    const tab = hub.attach("p", new FakeSocket(), "t", null);
    const pending = command(hub, "p", { type: "status" });
    await Promise.resolve();
    tab.close();
    const answer = await pending;
    expect(answer.status).toBe(409);
    expect(answer.body.error).toMatch(/closed/);
    expect(hub.tabCount("p")).toBe(0);
  });

  it("answers keepalive pings and drops a socket that sends nonsense", () => {
    const hub = new PairingHub({ appUrl: ORIGIN });
    const ws = new FakeSocket();
    const tab = hub.attach("p", ws, "t", null);
    tab.message("ping");
    expect(ws.sent).toEqual(["pong"]);
    tab.message("{not json");
    expect(ws.closedWith).toBe(1008);
  });

  it("limits the tabs of one pairing", () => {
    const hub = new PairingHub({ appUrl: ORIGIN });
    for (let i = 0; i < MAX_TABS; i++) {
      expect(hub.hasRoom("p")).toBe(true);
      hub.attach("p", new FakeSocket(), `t${i}`, null);
    }
    expect(hub.hasRoom("p")).toBe(false);
    expect(hub.hasRoom("other")).toBe(true);
  });

  it("caps the tab sockets in all and per client address, and frees them once on close", () => {
    const caps = new SocketCaps(3, 2);
    const a1 = caps.take("1.1.1.1")!;
    const a2 = caps.take("1.1.1.1")!;
    expect(caps.take("1.1.1.1")).toBeNull(); // per address
    const b1 = caps.take("2.2.2.2")!;
    expect(caps.take("3.3.3.3")).toBeNull(); // in all
    a1();
    a1(); // twice (socket and WebSocket close): counted once
    expect(caps.open).toBe(2);
    expect(caps.take("1.1.1.1")).not.toBeNull();
    a2();
    b1();
    expect(caps.open).toBe(1);
    expect(MAX_SOCKETS).toBeGreaterThan(MAX_SOCKETS_PER_IP);
  });

  it("reads an MCP body up to 2 MB, never more", async () => {
    const post = (body: BodyInit, headers: Record<string, string> = {}) => new Request("https://kurviq.example/mcp", { method: "POST", body, headers, duplex: "half" } as RequestInit);
    const small = await boundedBody(post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })));
    expect(await small!.json()).toMatchObject({ method: "tools/list" });
    expect(await boundedBody(post("x".repeat(MAX_MCP_BODY + 1)))).toBeNull();
    expect(await boundedBody(post("{}", { "content-length": String(MAX_MCP_BODY + 1) }))).toBeNull();
    // a stream without a length: cut off once it passes the cap
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 65_536;
        controller.enqueue(new Uint8Array(65_536));
      },
    });
    expect(await boundedBody(post(endless))).toBeNull();
    expect(sent).toBeLessThan(MAX_MCP_BODY + 200_000);
  });

  it("relays the scene API to the tab and tells the other tabs when an agent saved", async () => {
    const hub = new PairingHub({ appUrl: ORIGIN });
    const active = new FakeSocket();
    const other = new FakeSocket();
    const tab = hub.attach("p", active, "a", null);
    tab.message(JSON.stringify({ type: "state", state: { visible: true, focusedAt: 2 } }));
    hub.attach("p", other, "o", null);
    const saved = hub.fetch({ pairing: "p" }, "/api/scenes/x?y=1", { method: "PUT", headers: { "X-Kurviq-Version": "3", Cookie: "no" }, body: "{}" });
    await Promise.resolve();
    const [sent] = active.commands();
    expect(sent.command).toEqual({ type: "http", request: { method: "PUT", path: "/api/scenes/x?y=1", headers: { "x-kurviq-version": "3" }, body: "{}" } });
    tab.message(JSON.stringify({ type: "result", id: sent.id, ok: true, result: { status: 200, body: "saved", headers: {} } }));
    const res = await saved;
    expect([res.status, await res.text()]).toEqual([200, "saved"]);
    expect(other.sent.map((text) => JSON.parse(text))).toEqual([{ type: "scene-saved", source: "agent" }]);
  });

  it("flushes every tab showing the scene", async () => {
    const hub = new PairingHub({ appUrl: ORIGIN });
    const ws = new FakeSocket();
    const tab = hub.attach("p", ws, "t", null);
    tab.message(JSON.stringify({ type: "state", state: { current: "S" } }));
    const flushed = hub.fetch({ pairing: "p" }, "/api/app/flush", { method: "POST", body: JSON.stringify({ name: "S" }) });
    await Promise.resolve();
    tab.message(JSON.stringify({ type: "result", id: ws.commands()[0].id, ok: true, result: { pushed: true } }));
    expect(await (await flushed).json()).toEqual({ tabs: 1, results: [{ pushed: true }] });
  });
});

// ---------------------------------------------------------------------------
// the agent sign-in
// ---------------------------------------------------------------------------

describe("agent sign-in on the server", () => {
  const REDIRECT = "http://127.0.0.1:4567/cb";

  const post = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
    new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

  /** register, approve with `key`, exchange: the token answer */
  const signIn = async (ctx: StateCtx) => {
    const registered = await (await handleOAuth(post("/oauth/register", { redirect_uris: [REDIRECT] } as any), ctx))!.json();
    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const key = b64url(randomBytes(24));
    const approved = await handleOAuth(post("/oauth/approve", { client_id: registered.client_id, redirect_uri: REDIRECT, code_challenge: challenge, key }, { Origin: ORIGIN }), ctx);
    const code = new URL((await approved!.json()).redirect).searchParams.get("code")!;
    const exchange = () =>
      handleOAuth(post("/oauth/token", { grant_type: "authorization_code", code, client_id: registered.client_id, redirect_uri: REDIRECT, code_verifier: verifier }), ctx).then((res) => res!.json());
    return { key, exchange, clientId: registered.client_id as string };
  };

  it("seals like the Worker: each side opens what the other sealed", async () => {
    const env = { COOKIE_KEY } as any;
    expect(await unseal(KEYS, await workerSeal(env, { p: "x", e: 1 }, "oauth-access"), "oauth-access")).toEqual({ p: "x", e: 1 });
    expect(await workerUnseal(env, await seal(KEYS, { p: "y" }, "oauth-refresh"), "oauth-refresh")).toEqual({ p: "y" });
    expect(await unseal(KEYS, await seal(KEYS, { p: "y" }, "oauth-refresh"), "oauth-access")).toBeNull();
    // after a rotation the previous key still opens
    const rotated = { current: randomBytes(32).toString("base64"), previous: COOKIE_KEY };
    expect(await unseal(rotated, await seal(KEYS, { a: 1 }, "p"), "p")).toEqual({ a: 1 });
  });

  it("gives tokens for a code once, and they name the pairing of the browser's key", async () => {
    const { sql } = fakeSql();
    const ctx = ctxOf(sql);
    const { key, exchange } = await signIn(ctx);
    const tokens = await exchange();
    expect(tokens.access_token).toBeTruthy();
    expect((await exchange()).error).toBe("invalid_grant");
    const access = await bearerAccess(new Request(`${ORIGIN}/mcp`, { headers: { Authorization: `Bearer ${tokens.access_token}` } }), ctx, KEYS);
    expect(access).toEqual({ pairing: await pairingName(key) });
    expect(await bearerAccess(new Request(`${ORIGIN}/mcp`, { headers: { Authorization: "Bearer nonsense" } }), ctx, KEYS)).toBe("invalid");
    expect(await bearerAccess(new Request(`${ORIGIN}/mcp`), ctx, KEYS)).toBeNull();
  });

  it("the consent page keeps state and redirect_uri inside its JSON (no markup from a crafted link)", async () => {
    const { sql } = fakeSql();
    const ctx = ctxOf(sql);
    const evil = "https://agent.example/cb?x=</script><meta http-equiv=refresh content=0;url=https://evil.example>";
    const registered = await (await handleOAuth(post("/oauth/register", { redirect_uris: [evil] } as any), ctx))!.json();
    const state = "</script><button>Allow</button><!--\u2028\u2029&";
    const url = new URL(`${ORIGIN}/oauth/authorize`);
    for (const [k, v] of Object.entries({ client_id: registered.client_id, redirect_uri: evil, response_type: "code", code_challenge: "c".repeat(43), code_challenge_method: "S256", state })) {
      url.searchParams.set(k, v);
    }
    const html = await (await handleOAuth(new Request(url), ctx))!.text();
    const json = html.match(/<script type="application\/json" id="params">([^]*?)<\/script>/)![1];
    expect(json).not.toMatch(/[<>&\u2028\u2029]/);
    expect(JSON.parse(json)).toMatchObject({ state, redirect_uri: evil });
    expect(html).not.toContain("<meta http-equiv=refresh");
    expect(html).not.toContain("<button>Allow</button>");
    expect(scriptJson({ a: "</script>\u2028" })).toBe(String.raw`{"a":"\u003c/script\u003e\u2028"}`);
  });

  it("refuses an approval from another site and answers 503 without COOKIE_KEY", async () => {
    const { sql } = fakeSql();
    const refused = await handleOAuth(post("/oauth/approve", {}, { Origin: "https://evil.example" }), ctxOf(sql));
    expect(refused!.status).toBe(403);
    expect((await handleOAuth(post("/oauth/register", {}), ctxOf(sql, null)))!.status).toBe(503);
    // the metadata needs no key and names the public address
    const meta = await (await handleOAuth(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`), ctxOf(sql, null)))!.json();
    expect(meta.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
  });

  it("ends tokens bound to an account when its agent_epoch moves on (sign out everywhere)", async () => {
    const { sql, users } = fakeSql();
    const ctx = ctxOf(sql);
    const user = randomUUID();
    users.set(user, { epoch: 3 });
    const grant = await seal(KEYS, { p: "pair", c: "client", e: now() + 60, u: user, ae: 3 }, "oauth-access");
    const ask = () => bearerAccess(new Request(`${ORIGIN}/mcp`, { headers: { Authorization: `Bearer ${grant}` } }), ctx, KEYS);
    expect(await ask()).toEqual({ pairing: "pair", user, epoch: 3 });
    users.set(user, { epoch: 4 });
    expect(await ask()).toBe("invalid");
    users.set(user, { epoch: 3, deleted: true });
    expect(await ask()).toBe("invalid");
    // unbound tokens (signed out, or the Worker's) are not touched
    expect(await boundValid(sql, {})).toBe(true);
    expect(await boundValid(sql, { u: "not-a-uuid", ae: 1 })).toBe(false);
  });

  it("refreshes keeping the account, and refuses the refresh after sign out everywhere", async () => {
    const { sql, users } = fakeSql();
    const ctx = ctxOf(sql);
    const user = randomUUID();
    users.set(user, { epoch: 0 });
    const { clientId } = await signIn(ctx);
    const clientTag = createHash("sha256").update(`kurviq-client:${clientId}`).digest("hex").slice(0, 32);
    const refreshToken = await seal(KEYS, { p: "pair", c: clientTag, e: now() + 60, u: user, ae: 0 }, "oauth-refresh");
    const refresh = () => handleOAuth(post("/oauth/token", { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }), ctx).then((res) => res!.json());
    const fresh = await refresh();
    expect(await unseal(KEYS, fresh.access_token, "oauth-access")).toMatchObject({ p: "pair", u: user, ae: 0 });
    users.set(user, { epoch: 1 });
    expect((await refresh()).error).toBe("invalid_grant");
  });

  it("upload addresses carry the account too", async () => {
    const { sql, users } = fakeSql();
    const ctx = ctxOf(sql);
    const user = randomUUID();
    users.set(user, { epoch: 2 });
    const token = await uploadToken(KEYS, { pairing: "pair", user, epoch: 2 });
    expect(await uploadAccess(ctx, KEYS, token)).toEqual({ pairing: "pair", user, epoch: 2 });
    users.set(user, { epoch: 3 });
    expect(await uploadAccess(ctx, KEYS, token)).toBeNull();
    expect(await uploadAccess(ctx, KEYS, await uploadToken(KEYS, { pairing: "free" }))).toEqual({ pairing: "free" });
  });

  it("matches return addresses like the Worker", () => {
    expect(redirectMatches(["http://127.0.0.1:1/cb"], "http://127.0.0.1:2/cb")).toBe(true);
    expect(redirectMatches(["https://a.example/cb"], "https://b.example/cb")).toBe(false);
    expect(redirectMatches(["http://127.0.0.1:1/cb"], "http://127.0.0.1:2/cb#x")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// the MCP routes, uploads, the widget
// ---------------------------------------------------------------------------

describe("the MCP on the server", () => {
  it("asks for a sign-in, refuses the old link and has no event stream", async () => {
    const { sql } = fakeSql();
    const ctx = ctxOf(sql);
    const hub = new PairingHub({ appUrl: ORIGIN });
    const signedOut = await handleMcpRoute(new Request(`${ORIGIN}/mcp`, { method: "POST", body: "{}" }), ctx, hub);
    expect(signedOut!.status).toBe(401);
    expect(signedOut!.headers.get("WWW-Authenticate")).toContain(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    const old = await handleMcpRoute(
      new Request(`${ORIGIN}/mcp/${"k".repeat(32)}`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "read_scene" } }) }),
      ctx,
      hub,
    );
    expect((await old!.json()).result.content[0].text).toMatch(/old Kurviq link/);
    expect((await handleMcpRoute(new Request(`${ORIGIN}/mcp`), ctx, hub))!.status).toBe(405);
    expect((await handleMcpRoute(new Request(`${ORIGIN}/mcp/nope`, { method: "POST" }), ctx, hub))!.status).toBe(404);
    expect(await handleMcpRoute(new Request(`${ORIGIN}/mcpx`), ctx, hub)).toBeNull();
    expect((await handleMcpRoute(new Request(`${ORIGIN}/mcp/upload/bogus`, { method: "POST", body: "x" }), ctx, hub))!.status).toBe(404);
  });

  it("hands an uploaded image to the tab", async () => {
    const { sql } = fakeSql();
    const ctx = ctxOf(sql);
    const hub = new PairingHub({ appUrl: ORIGIN });
    const ws = new FakeSocket();
    const tab = hub.attach("pair", ws, "t", null);
    const token = await uploadToken(KEYS, { pairing: "pair" });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const answer = handleMcpRoute(new Request(`${ORIGIN}/mcp/upload/${token}`, { method: "POST", body: png }), ctx, hub);
    for (let i = 0; i < 20 && !ws.commands().length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const [sent] = ws.commands();
    expect(sent.command).toMatchObject({ type: "upload", file: { mimeType: "image/png" } });
    tab.message(JSON.stringify({ type: "result", id: sent.id, ok: true, result: { fileId: sent.command.file.id, width: 4, height: 2 } }));
    const body = await (await answer)!.json();
    expect(body).toMatchObject({ fileId: sent.command.file.id, mimeType: "image/png", width: 4 });
  });

  it("knows images by their bytes and tool calls by name", async () => {
    expect(imageType(new Uint8Array([0xff, 0xd8, 0xff, 0]))).toBe("image/jpeg");
    expect(imageType(new TextEncoder().encode("<!-- license --><svg></svg>"))).toBe("image/svg+xml");
    expect(imageType(new TextEncoder().encode("hello"))).toBeNull();
    expect(mcpToolOf("edit_scene")).toBe("edit_scene");
    expect(mcpToolOf("whatever")).toBe("other");
    expect(MCP_TOOLS.has("create_view")).toBe(true);
    const request = new Request(`${ORIGIN}/mcp`, { method: "POST", body: JSON.stringify([{ method: "tools/call", id: 1, params: { name: "a" } }, { method: "tools/list", id: 2 }]) });
    expect(await toolCalls(request)).toEqual([{ id: 1, name: "a" }]);
  });

  it("serves the widget and no local files", async () => {
    const dir = fileURLToPath(new URL("../../excalidraw-mcp/dist", import.meta.url));
    setWidgetSource(dir, null);
    await expect(readFile("/anything/secret.txt")).rejects.toThrow(/local files are not available/);
    setWidgetSource("/nonexistent", null);
    await expect(readFile("/bundle/mcp-app.html")).rejects.toThrow(/not available/);
  });
});

// ---------------------------------------------------------------------------
// redeemed codes in Postgres
// ---------------------------------------------------------------------------

const BASE = process.env.KURVIQ_TEST_PG;

describe.skipIf(!BASE)("redeemed codes in Postgres", () => {
  const dbName = `kurviq_agents_${process.pid}`;
  let admin: Sql;
  let sql: Sql;

  beforeAll(async () => {
    admin = connect(BASE!, 1);
    await admin.unsafe(`create database ${dbName}`);
    const url = new URL(BASE!);
    url.pathname = `/${dbName}`;
    sql = connect(url.toString(), 2);
    await migrate(sql, fileURLToPath(new URL("../../online/server/migrations", import.meta.url)));
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.unsafe(`drop database if exists ${dbName}`);
    await admin?.end();
  });

  it("redeems each code once, also when asked at the same time", async () => {
    const id = b64url(randomBytes(18));
    const results = await Promise.all([redeemCode(sql, id, now() + 60), redeemCode(sql, id, now() + 60), redeemCode(sql, id, now() + 60)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await redeemCode(sql, "short", now() + 60)).toBe(false);
  });

  it("checks the account's agent_epoch", async () => {
    const [user] = await sql<{ id: string }[]>`insert into users (google_sub, email) values (${`agents-${randomUUID()}`}, 'a@example.com') returning id`;
    expect(await boundValid(sql, { u: user.id, ae: 0 })).toBe(true);
    await sql`update users set agent_epoch = agent_epoch + 1 where id = ${user.id}`;
    expect(await boundValid(sql, { u: user.id, ae: 0 })).toBe(false);
  });
});
