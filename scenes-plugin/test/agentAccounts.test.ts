// Agents and accounts (online/server/src/agents): an agent reaches only the
// tabs of the account that allowed it. A grant of account A never reaches a
// tab signed in as B, a grant made signed out never a signed-in tab, and a
// tab whose account isn't known gets nothing; commands, scene requests,
// flushes and uploads alike. The tab's account comes from the server's
// session (its cookie), not from what the tab says.
import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { handleMcpRoute } from "../../online/server/src/agents/mcp";
import { uploadToken } from "../../online/server/src/agents/oauth";
import { PairingHub, tabServes } from "../../online/server/src/agents/pairing";
import { agentUpgrade, tabAccountOf } from "../../online/server/src/agents/routes";
import { hashSessionToken, newSessionToken } from "../../online/server/src/sessions";

import type { Config } from "../../online/server/src/config";
import type { Sql } from "../../online/server/src/db";
import type { StateCtx } from "../../online/server/src/serverState";

const ORIGIN = "https://kurviq.test-origin.example";
const KEYS = { current: randomBytes(32).toString("base64") };
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

class FakeSocket {
  readyState = 1;
  readonly sent: string[] = [];
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  messages() {
    return this.sent.filter((text) => text.startsWith("{")).map((text) => JSON.parse(text));
  }
  commands() {
    return this.messages().filter((message) => message.type === "command");
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** the hub with one tab per account: A, B, signed out (null), unknown (undefined) */
const hubWithTabs = () => {
  const hub = new PairingHub({ build: "b", appUrl: ORIGIN, timeoutOf: () => 50 });
  const tabs = {
    a: { ws: new FakeSocket(), handle: null as any },
    b: { ws: new FakeSocket(), handle: null as any },
    out: { ws: new FakeSocket(), handle: null as any },
    unknown: { ws: new FakeSocket(), handle: null as any },
  };
  tabs.a.handle = hub.attach("p", tabs.a.ws, "a", A);
  tabs.b.handle = hub.attach("p", tabs.b.ws, "b", B);
  tabs.out.handle = hub.attach("p", tabs.out.ws, "out", null);
  tabs.unknown.handle = hub.attach("p", tabs.unknown.ws, "unknown", undefined);
  // the unknown tab is the most recently focused: it would win if accounts didn't count
  tabs.unknown.handle.message(JSON.stringify({ type: "state", state: { visible: true, focusedAt: 99, current: "S" } }));
  return { hub, tabs };
};

/** answers the one command a tab got */
const answer = async (tab: { ws: FakeSocket; handle: any }, result: unknown) => {
  for (let i = 0; i < 20 && !tab.ws.commands().length; i++) {
    await tick();
  }
  const [sent] = tab.ws.commands();
  tab.handle.message(JSON.stringify({ type: "result", id: sent.id, ok: true, result }));
  return sent;
};

describe("an agent reaches only the tabs of its account", () => {
  it("tabServes: the same account, signed out only signed out, unknown never", () => {
    expect(tabServes({ account: A }, { user: A })).toBe(true);
    expect(tabServes({ account: B }, { user: A })).toBe(false);
    expect(tabServes({ account: A }, {})).toBe(false);
    expect(tabServes({ account: null }, {})).toBe(true);
    expect(tabServes({ account: null }, { user: A })).toBe(false);
    expect(tabServes({ account: undefined }, {})).toBe(false);
    expect(tabServes({ account: undefined }, { user: A })).toBe(false);
  });

  it("commands go to the account's tab, signed-out grants to the signed-out tab", async () => {
    const { hub, tabs } = hubWithTabs();
    const ofA = hub.fetch({ pairing: "p", user: A, epoch: 1 }, "/api/app/command", { method: "POST", body: JSON.stringify({ type: "status" }) });
    await answer(tabs.a, "from A");
    expect(await (await ofA).json()).toEqual({ ok: true, result: "from A" });
    const signedOut = hub.fetch({ pairing: "p" }, "/api/app/command", { method: "POST", body: JSON.stringify({ type: "status" }) });
    await answer(tabs.out, "signed out");
    expect(await (await signedOut).json()).toEqual({ ok: true, result: "signed out" });
    expect(tabs.b.ws.commands()).toEqual([]);
    expect(tabs.unknown.ws.commands()).toEqual([]);
  });

  it("an account with no tab of its own hears why, and its state shows no tab", async () => {
    const hub = new PairingHub({ build: "b", appUrl: ORIGIN });
    const b = new FakeSocket();
    hub.attach("p", b, "b", B);
    const res = await hub.fetch({ pairing: "p", user: A, epoch: 1 }, "/api/app/command", { method: "POST", body: JSON.stringify({ type: "status" }) });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/another account/);
    const state = await (await hub.fetch({ pairing: "p", user: A, epoch: 1 }, "/api/app/state")).json();
    expect(state).toMatchObject({ connected: false, tabs: 0, activeTab: null, otherAccountTabs: 1 });
    const scenes = await hub.fetch({ pairing: "p", user: A, epoch: 1 }, "/api/scenes");
    expect(scenes.status).toBe(409);
    expect(b.commands()).toEqual([]);
  });

  it("scene requests, their notes to other tabs and flushes stay within the account", async () => {
    const { hub, tabs } = hubWithTabs();
    const second = { ws: new FakeSocket(), handle: null as any };
    second.handle = hub.attach("p", second.ws, "a2", A);
    second.handle.message(JSON.stringify({ type: "state", state: { current: "S" } }));
    tabs.a.handle.message(JSON.stringify({ type: "state", state: { visible: true, focusedAt: 5, current: "S" } }));
    const saved = hub.fetch({ pairing: "p", user: A, epoch: 1 }, "/api/scenes/S", { method: "PUT", body: "{}" });
    await answer(tabs.a, { status: 200, body: "{}" });
    expect((await saved).status).toBe(200);
    expect(second.ws.messages()).toContainEqual({ type: "scene-saved", source: "agent" });
    for (const other of [tabs.b, tabs.out, tabs.unknown]) {
      expect(other.ws.messages()).toEqual([]);
    }
    // both of A's tabs show S: both flush (in turn), nobody else
    const flushA = new FakeSocket();
    const flushTab = { ws: flushA, handle: null as any };
    flushTab.handle = hub.attach("p", flushA, "a3", A);
    flushTab.handle.message(JSON.stringify({ type: "state", state: { current: "S" } }));
    second.handle.message(JSON.stringify({ type: "state", state: { current: "T" } }));
    tabs.a.handle.message(JSON.stringify({ type: "state", state: { current: "T" } }));
    const flushed = hub.fetch({ pairing: "p", user: A, epoch: 1 }, "/api/app/flush", { method: "POST", body: JSON.stringify({ name: "S" }) });
    const sent = await answer(flushTab, { flushed: true });
    expect(sent.command).toEqual({ type: "flush", name: "S" });
    expect(await (await flushed).json()).toEqual({ tabs: 1, results: [{ flushed: true }] });
    // the unknown tab shows S too, but is not flushed
    expect(tabs.unknown.ws.commands()).toEqual([]);
    expect(tabs.b.ws.commands()).toEqual([]);
    expect(tabs.out.ws.commands()).toEqual([]);
  });

  it("an upload of A's agent never reaches B's tab", async () => {
    const users = new Map([[A, 1]]);
    const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join("?").includes("from users")) {
        const epoch = users.get(String(values[0]));
        return epoch === undefined ? [] : [{ agent_epoch: epoch }];
      }
      return [];
    }) as unknown as Sql;
    const ctx = { sql, config: { publicOrigin: ORIGIN, cookieKey: KEYS.current, cookieKeyPrevious: null, build: "b" } as unknown as Config } as StateCtx;
    const hub = new PairingHub({ build: "b", appUrl: ORIGIN });
    const b = new FakeSocket();
    hub.attach("pair", b, "b", B);
    const token = await uploadToken(KEYS, { pairing: "pair", user: A, epoch: 1 });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const refused = await handleMcpRoute(new Request(`${ORIGIN}/mcp/upload/${token}`, { method: "POST", body: png }), ctx, hub);
    expect(refused!.status).toBe(409);
    expect((await refused!.json()).error).toMatch(/another account/);
    expect(b.commands()).toEqual([]);
    // A's own tab takes it
    const a = new FakeSocket();
    const tabA = hub.attach("pair", a, "a", A);
    const taken = handleMcpRoute(new Request(`${ORIGIN}/mcp/upload/${token}`, { method: "POST", body: png }), ctx, hub);
    const sent = await answer({ ws: a, handle: tabA }, { fileId: "f", width: 4, height: 2 });
    expect(sent.command.type).toBe("upload");
    expect((await taken)!.status).toBe(200);
    expect(b.commands()).toEqual([]);
  });
});

describe("the account of a tab's socket comes from the server's session", () => {
  const token = newSessionToken();
  const row = (expires = Date.now() + 60_000) => ({
    id_hash: hashSessionToken(token),
    kind: "web",
    origin: null,
    drive: true,
    created_at: new Date(),
    last_seen: new Date(),
    expires_at: new Date(expires),
    sealed_refresh_token: "x",
    user_id: A,
    google_sub: "sub-a",
    email: "a@example.com",
    name: null,
    avatar: null,
    email_verified: true,
    agent_epoch: 1,
  });
  const ctxWith = (sql: unknown) => ({ sql, config: { publicOrigin: ORIGIN } as unknown as Config }) as StateCtx;
  const sessions = (found: boolean) =>
    (async (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.join("?").includes("from sessions") && found && Buffer.compare(values[0] as Buffer, hashSessionToken(token)) === 0 ? [row()] : []) as unknown as Sql;

  it("names the session's account, null without a sign-in, and nothing it can't check", async () => {
    expect(await tabAccountOf(ctxWith(sessions(true)), `other=1; __Host-kq=${token}`)).toBe(A);
    // a session that ended (or another browser's token): signed out
    expect(await tabAccountOf(ctxWith(sessions(false)), `__Host-kq=${token}`)).toBeNull();
    expect(await tabAccountOf(ctxWith(sessions(true)), undefined)).toBeNull();
    // what the tab could claim (its URL, another cookie) doesn't count
    expect(await tabAccountOf(ctxWith(sessions(true)), `kq=${token}`)).toBeNull();
    // a sign-in from before the switch, not taken over yet: not known
    expect(await tabAccountOf(ctxWith(sessions(true)), "kq_google=sealed")).toBeUndefined();
    // the database can't be asked: an error (the upgrade is refused and tried again), never a socket with an unknown account
    const failing = (async () => {
      throw new Error("down");
    }) as unknown as Sql;
    await expect(tabAccountOf(ctxWith(failing), `__Host-kq=${token}`)).rejects.toThrow("down");
  });

  it("refuses a tab's socket with a retryable 503 while its session can't be checked (no socket that no agent would ever reach)", async () => {
    const failing = (async () => {
      throw new Error("down");
    }) as unknown as Sql;
    const written: string[] = [];
    let destroyed = false;
    const socket = { write: (text: string) => written.push(text), destroy: () => (destroyed = true), once: () => {} };
    const req = { url: `/live/${"k".repeat(32)}?tab=t1`, headers: { origin: ORIGIN, cookie: `__Host-kq=${token}` } };
    const handled = await agentUpgrade(ctxWith(failing), req as any, socket as any, Buffer.alloc(0), async () => ({ user: null, ip: "1.2.3.4" }));
    expect(handled).toBe(true);
    expect(written.join("")).toMatch(/^HTTP\/1\.1 503 /);
    expect(destroyed).toBe(true);
  });
});
