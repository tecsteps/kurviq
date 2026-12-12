// Server tabs on Kurviq's server (specs/2026-12-12-server-tab-concept.md §2-§4):
// - the route table (online/server/src/serverTabRoutes.ts), shared by Worker
//   and server: exact method, path, query and WebSocket, everything else 403
// - the server tab's in-memory sessions and the Worker's cookie reading
// - the hub (agents/pairing.ts): fresh user tabs first, then the account's
//   server tab (only for an agent allowed without a tab), then stale user
//   tabs; a request stays with its tab; the second line of refused commands;
//   an outdated server tab restarted once
// - ServerTabs (agents/serverTabs.ts): single-flight start, the limit and
//   eviction, failed starts, ends (idle, gone, recheck)
// - the MCP side (agents/mcp.ts, scenes-mcp/serverTabPolicy.mjs): texts,
//   tools without a tab, the tool / argument policy, web images refused
import { afterEach, describe, expect, it, vi } from "vitest";

import { AGENT_BATCH_HEADER, batchOfSave } from "../../online/server/src/api";
import { serverTabCommandRefusal } from "../../online/server/src/agents/serverTabCommands";
import { serverTabText, START_WAIT_MS, withoutTabTools } from "../../online/server/src/agents/mcp";
import { PairingHub, PING_MS, TAB_CHANGED_MESSAGE, WITHOUT_TAB_HINT } from "../../online/server/src/agents/pairing";
import { httpTabsControl, ServerTabs } from "../../online/server/src/agents/serverTabs";
import { serverTabCookieName, serverTabRoute } from "../../online/server/src/serverTabRoutes";
import {
  addServerTabSession,
  checkServerTabRequest,
  clearServerTabSessions,
  handleServerSessionRoute,
  isServerTab,
  serverSidAlive,
  serverTabSessionOf,
  sidOfToken,
} from "../../online/server/src/serverTabSessions";
import { kurviqCookies } from "../../online/worker/serverState";
import { serverTabToken, serverTabUser } from "../../online/worker/serverTab";
import { externalImageIds, refuseExternalImages, SERVER_TAB_TOOLS, serverTabRefusal } from "../../scenes-mcp/serverTabPolicy.mjs";

import type { AgentAccess } from "../../online/server/src/agents/oauth";
import type { TabsControl } from "../../online/server/src/agents/serverTabs";

const ORIGIN = "https://kurviq.test-origin.example";
const SCENE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TOKEN = "t".repeat(43);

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
  commands() {
    return this.sent.filter((text) => text.startsWith("{")).map((text) => JSON.parse(text)).filter((message) => message.type === "command");
  }
}

afterEach(() => {
  clearServerTabSessions();
  vi.useRealTimers();
});

// -----------------------------------------------------------------------------
// the route table
// -----------------------------------------------------------------------------

describe("the server tab's route table", () => {
  const route = (method: string, url: string, webSocket = false) => {
    const parsed = new URL(url, ORIGIN);
    return serverTabRoute({ method, path: parsed.pathname, search: parsed.search, webSocket });
  };

  it("takes exactly the scene API of its own scenes, the fonts and its socket", () => {
    expect(route("GET", "/api/scenes/me")).toBe("me");
    expect(route("GET", "/api/scenes")).toBe("list");
    expect(route("POST", "/api/scenes")).toBe("create");
    expect(route("GET", `/api/scenes/${SCENE}?version=12`)).toBe("read");
    expect(route("PUT", `/api/scenes/${SCENE}`)).toBe("save");
    expect(route("PATCH", `/api/scenes/${SCENE}?base=3`)).toBe("rename");
    expect(route("DELETE", `/api/scenes/${SCENE}?base=3`)).toBe("trash");
    expect(route("GET", `/api/scenes/${SCENE}/history`)).toBe("history");
    expect(route("GET", `/api/scenes/${SCENE}/changes?since=4`)).toBe("changes");
    expect(route("GET", `/api/scenes/${SCENE}/agent-version`)).toBe("agent-version");
    expect(route("GET", `/api/fonts/google?family=Inter`)).toBe("fonts");
    expect(route("GET", "/live/server", true)).toBe("live");
  });

  it("refuses everything else: sharing, members, trash, restore, forever, other queries, accounts, rooms, agents", () => {
    for (const [method, url, ws] of [
      ["GET", "/api/scenes?trash"],
      ["PATCH", `/api/scenes/${SCENE}`], // no base
      ["DELETE", `/api/scenes/${SCENE}?base=3&forever=1`],
      ["DELETE", `/api/scenes/${SCENE}`],
      ["GET", `/api/scenes/${SCENE}?version=1&version=2`],
      ["GET", `/api/scenes/${SCENE}?lean=1`],
      ["GET", `/api/scenes/${SCENE}/members`],
      ["POST", `/api/scenes/${SCENE}/members`],
      ["GET", `/api/scenes/${SCENE}/short-link`],
      ["POST", `/api/scenes/${SCENE}/restore`],
      ["GET", "/api/scenes/not-a-uuid"],
      ["GET", "/api/account"],
      ["GET", "/api/account/export"],
      ["DELETE", "/api/account"],
      ["GET", "/api/agents"],
      ["POST", "/api/agents/revoke-key"],
      ["GET", "/api/drive/imports"],
      ["GET", `/live/${"a".repeat(32)}`, true],
      ["GET", "/live/server"], // not an upgrade
      ["GET", "/api/scenes", true],
      ["GET", "/api/fonts/google"],
      ["GET", "/api/fonts/google?family=<script>"],
      ["GET", "/mcp"],
      ["GET", "/auth/logout"],
    ] as Array<[string, string, boolean?]>) {
      expect(route(method, url, ws ?? false), `${method} ${url}`).toBeNull();
    }
  });

  it("names its cookie like the session's (__Host- only on https)", () => {
    expect(serverTabCookieName("https://kurviq.com")).toBe("__Host-kqs");
    expect(serverTabCookieName("http://localhost:8790")).toBe("kqs");
  });
});

// -----------------------------------------------------------------------------
// sessions and the Worker's side
// -----------------------------------------------------------------------------

describe("the server tab's session", () => {
  const session = { sid: sidOfToken(TOKEN), user: A, sub: "sub-a", email: "a@example.test", name: null, avatar: null, startedAt: 1000 };
  const identity = (user: Record<string, unknown> | null) => ({ ip: "", user }) as any;

  it("lives in memory only: alive while started, for its own account, checked on every request", () => {
    expect(serverSidAlive(session.sid)).toBe(false);
    addServerTabSession(session);
    expect(serverTabSessionOf(session.sid)).toEqual(session);
    expect(serverSidAlive(session.sid, { userId: A, sub: "sub-a" })).toBe(true);
    expect(serverSidAlive(session.sid, { userId: B })).toBe(false);
    expect(serverSidAlive(session.sid, { sub: "other" })).toBe(false);
    const user = { sub: "sub-a", email: "a@example.test", sid: session.sid, kind: "server" };
    expect(isServerTab(user as any)).toBe(true);
    expect(isServerTab({ sub: "x" } as any)).toBe(false);
    expect(checkServerTabRequest(identity(user), { method: "GET", url: new URL(`${ORIGIN}/api/scenes`) })).toEqual(session);
    expect(() => checkServerTabRequest(identity(user), { method: "GET", url: new URL(`${ORIGIN}/api/account`) })).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => checkServerTabRequest(identity({ ...user, sub: "sub-b" }), { method: "GET", url: new URL(`${ORIGIN}/api/scenes`) })).toThrow(expect.objectContaining({ status: 401 }));
    clearServerTabSessions();
    expect(() => checkServerTabRequest(identity(user), { method: "GET", url: new URL(`${ORIGIN}/api/scenes`) })).toThrow(expect.objectContaining({ status: 401 }));
  });

  it("the Worker asks who a token is: the session, or signed out (never for a wrong token)", async () => {
    addServerTabSession(session);
    const ask = async (body: unknown) => (await handleServerSessionRoute(new Request("https://server.invalid/internal/server-session", { method: "POST", body: JSON.stringify(body) }), {} as any))!.json();
    expect(await ask({ token: TOKEN })).toEqual({ session: { sub: "sub-a", email: "a@example.test", name: null, avatar: null, sid: session.sid, startedAt: 1000 } });
    expect(await ask({ token: "u".repeat(43) })).toEqual({ signedOut: true });
    expect(await ask({ token: "short" })).toEqual({ signedOut: true });
    expect(await ask({})).toEqual({ signedOut: true });
    expect(await handleServerSessionRoute(new Request("https://server.invalid/internal/session", { method: "POST" }), {} as any)).toBeNull();
  });

  it("the Worker reads only its own cookie, and sends it to the server only with the socket", async () => {
    const request = (cookie: string) => new Request(`${ORIGIN}/api/scenes`, { headers: { Cookie: cookie } });
    expect(serverTabToken(request(`other=1; __Host-kqs=${TOKEN}`))).toBe(TOKEN);
    expect(serverTabToken(request(`kqs=${TOKEN}`))).toBe(TOKEN);
    expect(serverTabToken(request(`__Host-kq=${TOKEN}`))).toBeNull();
    expect(serverTabToken(request("__Host-kqs=short"))).toBeNull();
    expect(kurviqCookies(`__Host-kq=a; __Host-kqs=${TOKEN}; x=1`)).toBe("__Host-kq=a");
    expect(kurviqCookies(`__Host-kq=a; __Host-kqs=${TOKEN}; x=1`, true)).toBe(`__Host-kqs=${TOKEN}`);
    // off, or no cookie: nothing; a route outside the table: 403 before the server is asked
    const env = { SERVER_STATE: "on", CLOUD_ORIGIN: "https://cloud.invalid", EDGE_SECRET: "s" } as any;
    const account = new Request(`${ORIGIN}/api/account`, { headers: { Cookie: `__Host-kqs=${TOKEN}` } });
    expect(await serverTabUser(account, { ...env, SERVER_STATE: "off" }, new URL(account.url), false)).toBeNull();
    expect(await serverTabUser(new Request(`${ORIGIN}/api/scenes`), env, new URL(`${ORIGIN}/api/scenes`), false)).toBeNull();
    const refused = await serverTabUser(account, env, new URL(account.url), false);
    expect(refused).toBeInstanceOf(Response);
    expect((refused as Response).status).toBe(403);
  });
});

describe("the agent's batch id of a whole save", () => {
  const req = (value?: string) => ({ headers: value === undefined ? {} : { [AGENT_BATCH_HEADER]: value } }) as any;
  it("is taken from X-Kurviq-Batch for an agent's save (it wins over the body's), never for a person's", () => {
    expect(batchOfSave(req("agent:req-1"), "agent", "body-batch")).toBe("agent:req-1");
    expect(batchOfSave(req(), "agent", "body-batch")).toBe("body-batch");
    expect(batchOfSave(req("agent:req-1"), "user", "body-batch")).toBe("body-batch");
    expect(batchOfSave(req("agent:has space"), "agent", undefined)).toBeUndefined();
    expect(batchOfSave(req(`agent:${"x".repeat(65)}`), "agent", undefined)).toBeUndefined();
    expect(batchOfSave(req("user:1"), "agent", undefined)).toBeUndefined();
  });
});

// -----------------------------------------------------------------------------
// the hub
// -----------------------------------------------------------------------------

describe("the hub with server tabs", () => {
  const allowed: AgentAccess = { pairing: "p", user: A, epoch: 0, grant: "g", withoutTab: true };
  const tabOnly: AgentAccess = { pairing: "p", user: A, epoch: 0, grant: "g", withoutTab: false };

  const setup = () => {
    let clock = 1_000_000;
    const outdated = vi.fn(async () => false);
    const used = vi.fn();
    const hub = new PairingHub({ appUrl: ORIGIN, now: () => clock, serverTabs: { used, outdated } });
    const user = new FakeSocket();
    const userTab = hub.attach("p", user, "user-tab", A);
    userTab.message(JSON.stringify({ type: "state", state: { visible: true, focusedAt: 1, current: "Plan" } }));
    const server = new FakeSocket();
    const serverTab = hub.attachServer(A, server);
    serverTab.message(JSON.stringify({ type: "state", state: { visible: true, current: null } }));
    return { hub, user, userTab, server, serverTab, outdated, used, tick: (ms: number) => (clock += ms) };
  };
  const answer = (handlers: { message: (raw: string) => void }, socket: FakeSocket, result: unknown = { ok: 1 }) =>
    handlers.message(JSON.stringify({ type: "result", id: socket.commands().at(-1).id, ok: true, result }));

  it("a user tab that pinged within 45 s wins; then the server tab (only for an agent allowed without a tab); then stale user tabs", () => {
    const { hub, tick, userTab } = setup();
    expect(hub.appState(allowed)).toMatchObject({ connected: true, activeTab: "user-tab", tabs: 1 });
    expect(hub.servedByServerTab(allowed)).toBe(false);
    tick(PING_MS + 1);
    expect(hub.appState(allowed)).toMatchObject({ connected: true, activeTab: "server", serverTab: true, tabs: 1 });
    expect(hub.servedByServerTab(allowed)).toBe(true);
    expect(hub.hasFreshUserTab(allowed)).toBe(false);
    // the agent allowed only through the open tab: the stale user tab, never the server tab
    expect(hub.appState(tabOnly)).toMatchObject({ activeTab: "user-tab" });
    expect(hub.appState(tabOnly)).not.toHaveProperty("serverTab");
    // a ping makes the user tab fresh again
    userTab.message("ping");
    expect(hub.appState(allowed)).toMatchObject({ activeTab: "user-tab" });
    // another account's agent never reaches A's server tab
    expect(hub.appState({ ...allowed, user: B })).toMatchObject({ connected: false });
  });

  it("a request stays with the tab its first call picked: a tab change in between ends it with an error, not on another tab", async () => {
    const { hub, tick, user, userTab } = setup();
    tick(PING_MS + 1);
    const pin = {};
    expect(hub.appState(allowed, pin)).toMatchObject({ serverTab: true });
    userTab.message("ping"); // the user opened Kurviq meanwhile
    expect(hub.appState(allowed, pin)).toMatchObject({ serverTab: true }); // still the request's tab
    hub.closeServerTab(A);
    const res = await hub.fetch(allowed, "/api/app/command", { method: "POST", body: JSON.stringify({ type: "status" }) }, pin);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(TAB_CHANGED_MESSAGE);
    expect(user.commands()).toEqual([]);
  });

  it("refuses to a server tab what needs the user's tab (the second line); the user tab still takes it", async () => {
    const { hub, tick, server, serverTab } = setup();
    tick(PING_MS + 1);
    const command = (body: unknown) => hub.fetch(allowed, "/api/app/command", { method: "POST", body: JSON.stringify(body) });
    for (const body of [{ type: "open", name: "x" }, { type: "short-link" }, { type: "local-only" }, { type: "conflict-resolve" }, { type: "create", open: true }, { type: "local-save", name: "x" }, { type: "render" }, { type: "render", conflict: { name: "x" } }]) {
      const res = await command(body); // NOSONAR S9382: one after the other on purpose
      expect(res.status, JSON.stringify(body)).toBe(403);
    }
    expect(server.commands()).toEqual([]);
    // allowed ones go through
    const rendered = command({ type: "render", sceneName: "Plan" });
    await Promise.resolve();
    answer(serverTab, server, { png: "x" });
    expect((await rendered).status).toBe(200);
  });

  it("an outdated server tab is restarted once and the command sent again", async () => {
    const { hub, tick, server, serverTab, outdated } = setup();
    tick(PING_MS + 1);
    const second = new FakeSocket();
    let secondTab: { message: (raw: string) => void } | null = null;
    outdated.mockImplementation(async () => {
      secondTab = hub.attachServer(A, second);
      return true;
    });
    const pending = hub.fetch(allowed, "/api/app/command", { method: "POST", body: JSON.stringify({ type: "status" }) }, {});
    await Promise.resolve();
    serverTab.message(JSON.stringify({ type: "result", id: server.commands()[0].id, ok: false, error: "Kurviq in the user's browser was an older version than the server: reload" }));
    await vi.waitFor(() => expect(second.commands()).toHaveLength(1));
    expect(outdated).toHaveBeenCalledWith(A);
    expect(second.commands()[0].command).toEqual({ type: "status" });
    answer(secondTab!, second, { fine: true });
    expect(await (await pending).json()).toEqual({ ok: true, result: { fine: true } });
  });

  it("closing a browser's pairing closes its user tabs, never the server tab; a second server socket replaces the first", () => {
    const { hub, user, server } = setup();
    hub.closePairing("p");
    expect(user.closedWith).toBe(4401);
    expect(server.closedWith).toBeNull();
    const again = new FakeSocket();
    hub.attachServer(A, again);
    expect(server.closedWith).toBe(4000);
    expect(hub.hasServerTab(A)).toBe(true);
    expect(hub.sessionIds().size).toBe(0);
  });

  it("tells a bound agent without the switch how to work without a tab", () => {
    const hub = new PairingHub({ appUrl: ORIGIN });
    expect(hub.appState(tabOnly)).toMatchObject({ connected: false });
    expect(hub.notOpen(false, tabOnly).message).toContain(WITHOUT_TAB_HINT);
    expect(hub.notOpen(false, allowed).message).not.toContain(WITHOUT_TAB_HINT);
    expect(hub.notOpen(false, { pairing: "p" }).message).not.toContain(WITHOUT_TAB_HINT);
  });

  it("knows when the server tab is busy and when it last took an upload", async () => {
    const { hub, tick, server, serverTab, used } = setup();
    tick(PING_MS + 1);
    expect(hub.busy(A)).toBe(false);
    const upload = hub.fetch(allowed, "/api/app/command", { method: "POST", body: JSON.stringify({ type: "upload", file: {} }) });
    await Promise.resolve();
    expect(hub.busy(A)).toBe(true);
    expect(hub.lastUpload(A)).toBeGreaterThan(0);
    expect(used).toHaveBeenCalledWith(A);
    answer(serverTab, server);
    expect((await upload).status).toBe(200);
    expect(hub.busy(A)).toBe(false);
  });
});

// -----------------------------------------------------------------------------
// ServerTabs
// -----------------------------------------------------------------------------

describe("ServerTabs: starting, limits, ends", () => {
  const allowedOf = (user: string): AgentAccess => ({ pairing: `p-${user}`, user, epoch: 0, grant: `g-${user}`, withoutTab: true });
  const rowOf = (id: string) => ({ id, sub: `sub-${id}`, email: `${id}@example.test`, name: null, avatar: null });

  const setup = ({ max = 2, mode = "on" as const, openAnswer = "ok" as "ok" | "busy" | "exists" | "failed", eligible = async (id: string) => rowOf(id) as any } = {}) => {
    let clock = 10_000_000;
    const hub = new PairingHub({ appUrl: ORIGIN, now: () => clock });
    const opened: Array<{ id: string; cookie: string; email: string }> = [];
    const closed: string[] = [];
    let release: (() => void) | null = null;
    const control: TabsControl = {
      open: vi.fn(async (id, cookie, email) => {
        opened.push({ id, cookie, email });
        await new Promise<void>((resolve) => (release = resolve));
        return openAnswer;
      }),
      close: vi.fn(async (id) => void closed.push(id)),
      reset: vi.fn(async () => {}),
    };
    const tabs = new ServerTabs({ hub, control, mode, owners: ["owner@example.test"], max, eligible: vi.fn(eligible), now: () => clock, connectMs: 1_000, goneMs: 1_000 });
    const connect = (user: string) => {
      const socket = new FakeSocket();
      hub.attachServer(user, socket);
      tabs.connected(user);
      return socket;
    };
    return { hub, tabs, control, opened, closed, connect, release: () => release?.(), tick: (ms: number) => (clock += ms) };
  };

  it("starts one per account however many ask at once (single flight), its session ready before the tab opens", async () => {
    const { tabs, opened, connect, release, control } = setup();
    const asks = await Promise.all([tabs.ensure(allowedOf(A)), tabs.ensure(allowedOf(A)), tabs.ensure(allowedOf(A))]);
    expect(asks).toEqual(["starting", "starting", "starting"]);
    expect(control.open).toHaveBeenCalledTimes(1);
    expect(tabs.size).toBe(1);
    // the cookie it got opens its session
    expect(serverTabSessionOf(sidOfToken(opened[0].cookie))).toMatchObject({ user: A, email: `${A}@example.test` });
    const waiting = tabs.ensure(allowedOf(A), 5_000);
    connect(A);
    release();
    expect(await waiting).toBe("ready");
    expect(tabs.running(A)).toBe(true);
    expect(await tabs.ensure(allowedOf(A))).toBe("ready");
  });

  it("never for an agent not allowed without a tab, a legacy one, the switch off, or an account not eligible / not an owner", async () => {
    expect(await setup().tabs.ensure({ ...allowedOf(A), withoutTab: false })).toBe("unavailable");
    expect(await setup().tabs.ensure({ ...allowedOf(A), legacy: true })).toBe("unavailable");
    expect(await setup().tabs.ensure({ pairing: "p" })).toBe("unavailable");
    expect(await setup({ mode: "off" as any }).tabs.ensure(allowedOf(A))).toBe("unavailable");
    expect(await setup({ eligible: async () => null }).tabs.ensure(allowedOf(A))).toBe("unavailable");
    expect(await setup({ mode: "owner" as any }).tabs.ensure(allowedOf(A))).toBe("unavailable");
    const owner = setup({ mode: "owner" as any, eligible: async (id) => ({ ...rowOf(id), email: "Owner@Example.test" }) });
    expect(await owner.tabs.ensure(allowedOf(A))).toBe("starting");
  });

  it("full: the least recently used idle tab makes room, a busy one never (then busy)", async () => {
    const { tabs, connect, release, tick, hub, closed } = setup({ max: 1 });
    await tabs.ensure(allowedOf(A));
    const socketA = connect(A);
    release();
    // A is used right now: B has to wait
    expect(await tabs.ensure(allowedOf(B))).toBe("busy");
    tick(61_000);
    // A has a command waiting: still busy
    const pending = hub.fetch(allowedOf(A), "/api/app/command", { method: "POST", body: JSON.stringify({ type: "status" }) });
    await Promise.resolve();
    expect(await tabs.ensure(allowedOf(B))).toBe("busy");
    hub.closeServerTab(A); // ends the command
    await pending;
    // now idle and nothing waiting: evicted for B
    socketA.readyState = 1;
    expect(await tabs.ensure(allowedOf(B))).toBe("starting");
    expect(tabs.accounts()).toEqual([B]);
    expect(closed).toHaveLength(1);
  });

  it("a tab that took an upload within 10 minutes is not evicted", async () => {
    const { tabs, connect, release, tick, hub } = setup({ max: 1 });
    await tabs.ensure(allowedOf(A));
    const socket = connect(A);
    release();
    tick(61_000);
    const upload = hub.fetch(allowedOf(A), "/api/app/command", { method: "POST", body: JSON.stringify({ type: "upload", file: {} }) });
    await Promise.resolve();
    socket.sent.length = 0;
    hub.closeServerTab(A);
    await upload;
    tabs.connected(A);
    expect(await tabs.ensure(allowedOf(B))).toBe("busy");
  });

  it("a failed start is reported to those waiting and not tried again for a minute", async () => {
    const { tabs, release, tick, control } = setup({ openAnswer: "failed" });
    const waiting = tabs.ensure(allowedOf(A), 5_000);
    await vi.waitFor(() => expect(control.open).toHaveBeenCalled());
    release();
    expect(await waiting).toBe("failed");
    expect(tabs.size).toBe(0);
    expect(await tabs.ensure(allowedOf(A))).toBe("failed");
    tick(61_000);
    expect(await tabs.ensure(allowedOf(A))).toBe("starting");
  });

  it("a tab that never connects fails after the connect time", async () => {
    vi.useFakeTimers();
    const { tabs, release } = setup();
    expect(await tabs.ensure(allowedOf(A))).toBe("starting");
    release();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(tabs.size).toBe(0);
  });

  it("its socket away for a moment (a Worker deploy): the agent waits for it like a start, never hears \"not open\"", async () => {
    vi.useFakeTimers();
    const { tabs, connect, release, hub } = setup();
    await tabs.ensure(allowedOf(A));
    connect(A);
    release();
    expect(await tabs.ensure(allowedOf(A))).toBe("ready");
    hub.closeServerTab(A);
    tabs.closed(A);
    expect(await tabs.ensure(allowedOf(A))).toBe("starting");
    const waiting = tabs.ensure(allowedOf(A), 5_000);
    connect(A);
    expect(await waiting).toBe("ready");
    expect(await tabs.ensure(allowedOf(A))).toBe("ready");
    // away again and stopped meanwhile: the waiting agent hears it at once
    hub.closeServerTab(A);
    tabs.closed(A);
    const stopped = tabs.ensure(allowedOf(A), 5_000);
    tabs.stop(A);
    expect(await stopped).toBe("failed");
    vi.useRealTimers();
  });

  it("ends: its socket gone (crashed), idle, rechecked as no longer eligible; stopping drops its session at once", async () => {
    vi.useFakeTimers();
    let eligible = true;
    const { tabs, connect, release, tick, opened, hub } = setup({ eligible: async (id) => (eligible ? (rowOf(id) as any) : null) });
    await tabs.ensure(allowedOf(A));
    const socket = connect(A);
    release();
    const sid = sidOfToken(opened[0].cookie);
    // gone, back within the time: kept
    hub.closeServerTab(A);
    tabs.closed(A);
    connect(A);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(tabs.running(A)).toBe(true);
    // idle
    tick(10 * 60_000);
    tabs.sweepIdle();
    expect(tabs.size).toBe(0);
    expect(serverTabSessionOf(sid)).toBeNull();
    expect(socket.closedWith).not.toBeNull();
    // recheck
    await tabs.ensure(allowedOf(A));
    connect(A);
    release();
    await tabs.recheck(A);
    expect(tabs.running(A)).toBe(true);
    eligible = false;
    await tabs.recheckAll();
    expect(tabs.size).toBe(0);
  });

  it("the control API over HTTP: bearer secret, 201 ok, 503 busy, 409 exists, else failed", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    let status = 201;
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(null, { status });
    }) as unknown as typeof fetch;
    const control = httpTabsControl("http://tabs:8091", "secret", fetchFn);
    expect(await control.open("st-1", TOKEN, "a@example.test")).toBe("ok");
    expect(calls[0].url).toBe("http://tabs:8091/tabs");
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer secret");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ id: "st-1", cookie: TOKEN, seed: { email: "a@example.test" } });
    status = 503;
    expect(await control.open("st-1", TOKEN, "a")).toBe("busy");
    status = 409;
    expect(await control.open("st-1", TOKEN, "a")).toBe("exists");
    status = 500;
    expect(await control.open("st-1", TOKEN, "a")).toBe("failed");
    await control.close("st-1");
    expect(calls.at(-1)).toMatchObject({ url: "http://tabs:8091/tabs/st-1", init: { method: "DELETE" } });
    await control.reset();
    expect(calls.at(-1)).toMatchObject({ url: "http://tabs:8091/tabs", init: { method: "DELETE" } });
  });
});

// -----------------------------------------------------------------------------
// the MCP side
// -----------------------------------------------------------------------------

describe("agents on the server tab: texts and policy", () => {
  it("tells the agent what to do while the server tab isn't ready", () => {
    expect(serverTabText("starting", ORIGIN)).toMatch(/opening your scenes, try again in a few seconds/);
    expect(serverTabText("busy", ORIGIN)).toMatch(/busy.*try again in a minute.*open/);
    expect(serverTabText("failed", ORIGIN)).toMatch(/could not open.*try again in a minute/);
    expect(START_WAIT_MS).toBe(10_000);
  });

  it("send_feedback works without a tab for agents with a grant or an account; read_me for everyone", () => {
    expect([...withoutTabTools({ pairing: "p" })]).toEqual(["read_me"]);
    expect(withoutTabTools({ pairing: "p", user: A, legacy: true }).has("send_feedback")).toBe(true);
    expect(withoutTabTools({ pairing: "p", user: A, grant: "g" }).has("send_feedback")).toBe(true);
  });

  it("refuses the tools and arguments that need the user's tab", () => {
    expect(serverTabRefusal("open_scene", {})).toMatch(/needs the user's open Kurviq tab/);
    for (const name of ["set_local_only", "short_link", "get_conflict", "resolve_conflict", "export_to_excalidraw", "read_open_scene", "edit_open_scene", "save_open_scene", "export_pdf"]) {
      expect(serverTabRefusal(name, {}), name).not.toBeNull();
    }
    expect(serverTabRefusal("save_scene", { name: "x", open: true })).toMatch(/open: true/);
    expect(serverTabRefusal("save_scene", { name: "x", replace: true })).toMatch(/replace: true/);
    expect(serverTabRefusal("save_scene", { name: "x", local: true })).toMatch(/local-only/);
    expect(serverTabRefusal("clone_scene", { name: "x", newName: "y", open: true })).toMatch(/open: true/);
    expect(serverTabRefusal("view_scene", {})).toMatch(/scene name/);
    for (const name of SERVER_TAB_TOOLS) {
      expect(serverTabRefusal(name, { name: "x" }), name).toBeNull();
    }
    expect(serverTabRefusal("view_scene", { checkpointId: "c1" })).toBeNull();
  });

  it("refuses images from web addresses before anything is fetched; data URLs, svg, icons and uploads pass", () => {
    const elements = [
      { type: "image", id: "web", src: "https://example.com/a.png" },
      { type: "image", id: "file", src: "file:///etc/passwd" },
      { type: "image", id: "data", src: "data:image/png;base64,AAAA" },
      { type: "image", id: "icon", icon: "lucide:database" },
      { type: "image", id: "up", fileId: "f1", src: "https://ignored.example" },
      { type: "rectangle", id: "r" },
    ];
    expect(externalImageIds(elements)).toEqual(["web", "file"]);
    expect(() => refuseExternalImages(elements)).toThrow(/web, file/);
    expect(() => refuseExternalImages(elements.slice(2))).not.toThrow();
    expect(externalImageIds(null)).toEqual([]);
  });

  it("the hub's second line, command by command", () => {
    expect(serverTabCommandRefusal({ type: "open" })).not.toBeNull();
    expect(serverTabCommandRefusal({ type: "create", open: true })).not.toBeNull();
    expect(serverTabCommandRefusal({ type: "create" })).toBeNull();
    expect(serverTabCommandRefusal({ type: "local-save", replace: true })).not.toBeNull();
    expect(serverTabCommandRefusal({ type: "render", scene: { elements: [] } })).toBeNull();
    expect(serverTabCommandRefusal({ type: "render", targetScene: "Plan" })).not.toBeNull(); // the open canvas (APP-6)
    expect(serverTabCommandRefusal({ type: "render", sceneName: "Plan" })).toBeNull();
    expect(serverTabCommandRefusal({ type: "render" })).not.toBeNull();
    expect(serverTabCommandRefusal({ type: "status" })).toBeNull();
    expect(serverTabCommandRefusal({ type: "upload" })).toBeNull();
  });
});
