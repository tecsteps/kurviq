// Agent pairings on the server (phase 6; before: the Worker's Durable Object
// online/worker/pairing.ts). A pairing is one browser that allowed agents
// (named by the hash of its agent key, never the key). The browser's Kurviq
// tabs are connected here with a WebSocket; the remote MCP's requests to "the
// scenes server" are answered here (app state) or by the most suitable tab
// (commands, /api/scenes…: the tab reads and saves with the user's sign-in).
//
// Nothing is stored: the open sockets and the commands waiting for an answer
// are all there is, in this process's memory (one server process). A restart
// closes the sockets; the tabs reconnect.

import { createReceiver, sendMessage } from "../../../../scenes-plugin/src/online/frames";
import { bestTab, commandTimeout, FLUSH_TIMEOUT_MS } from "../../../../scenes-mcp/tabRelay.mjs";

import type { AgentAccess } from "./oauth";

type TabState = {
  current?: string | null;
  dirty?: boolean;
  visible?: boolean;
  focusedAt?: number;
  drive?: boolean;
};

/** what the hub needs of a socket (the `ws` package's WebSocket has it) */
export type TabSocket = {
  readonly readyState: number;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
};

const OPEN = 1;

/**
 * The account a tab is signed in with, as the server's session (its cookie
 * when the socket opened) says, never as the tab claims: the account's id,
 * null signed out, undefined not known (no agent reaches such a tab).
 */
export type TabAccount = string | null | undefined;

/** sid: the session the tab's socket opened with (../sessions.ts sidOf; none signed out): the socket closes when it ends */
type Tab = { ws: TabSocket; tab: string; account: TabAccount; sid?: string; connectedAt: number; state: TabState; receive: (raw: string) => any };

/**
 * An agent reaches only the tabs of the account that allowed it: a grant of
 * account A never a tab signed in as B, a grant made signed out only signed-out tabs.
 */
export const tabServes = (tab: { account: TabAccount }, access: Pick<AgentAccess, "user">) => tab.account !== undefined && tab.account === (access.user ?? null);

type Pending = {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** the tab the command was sent to */
  tab: Tab;
};

/** connected tabs per agent link (one person, a few tabs and devices) */
export const MAX_TABS = 20;

/** tab sockets in this process, and per client address (the address the Worker signed): a flood of pairings can't exhaust it */
export const MAX_SOCKETS = 5_000;
export const MAX_SOCKETS_PER_IP = 60;

/** counts the open tab sockets; take() answers a release (call it once on close), or null when a cap is reached */
export class SocketCaps {
  private total = 0;
  private readonly perIp = new Map<string, number>();

  constructor(
    private readonly max = MAX_SOCKETS,
    private readonly maxPerIp = MAX_SOCKETS_PER_IP,
  ) {}

  take(ip: string): (() => void) | null {
    const mine = this.perIp.get(ip) ?? 0;
    if (this.total >= this.max || mine >= this.maxPerIp) {
      return null;
    }
    this.total++;
    this.perIp.set(ip, mine + 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.total--;
      const left = (this.perIp.get(ip) ?? 1) - 1;
      if (left > 0) {
        this.perIp.set(ip, left);
      } else {
        this.perIp.delete(ip);
      }
    };
  }

  get open() {
    return this.total;
  }
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

/** what an agent hears when Kurviq is open only in tabs of another account (or signed in, for an agent allowed signed out) */
export const otherAccountMessage = (appUrl: string) =>
  `Kurviq is open in the user's browser, but signed in with another account than the one that allowed this agent (or the agent was allowed while signed out). The agent works only with the account that allowed it: ask the user to sign in to ${appUrl} with that account, or to allow this agent again while signed in with the account they use now (in Claude Code: /mcp → kurviq → Re-authenticate).`;

export type HubOptions = {
  /** Kurviq's address, named in the messages to agents */
  appUrl: string;
  /** command timeouts (tests shorten them) */
  timeoutOf?: (type: string) => number;
};

/** one pairing: its tabs and the commands they work on */
class Pairing {
  readonly tabs = new Set<Tab>();
  readonly pending = new Map<string, Pending>();

  constructor(private readonly hub: PairingHub) {}

  /** the open tabs this agent may use (those of its account) */
  private openTabs(access: AgentAccess) {
    return [...this.tabs].filter((tab) => tab.ws.readyState === OPEN && tabServes(tab, access));
  }

  /** open tabs of other accounts (the agent can't use them; it hears why) */
  otherTabs(access: AgentAccess) {
    return [...this.tabs].filter((tab) => tab.ws.readyState === OPEN && !tabServes(tab, access)).length;
  }

  /** the tab agents talk to: the visible, most recently focused one (or the one showing `scene`) */
  activeTab(access: AgentAccess, scene?: string | null): Tab | null {
    const rank = (tab: Tab) => ({ visible: tab.state.visible, focusedAt: tab.state.focusedAt, connectedAt: tab.connectedAt });
    const pick = (onlyScene?: string | null): Tab | null =>
      bestTab(
        this.openTabs(access).filter((tab) => onlyScene === undefined || (tab.state.current ?? null) === onlyScene),
        rank,
      );
    return (scene === undefined ? null : pick(scene)) ?? pick();
  }

  /** the tab for a command, or why there is none (409) */
  tabFor(access: AgentAccess, scene?: string | null): Tab {
    const tab = this.activeTab(access, scene);
    if (!tab) {
      throw this.hub.notOpen(this.otherTabs(access) > 0);
    }
    return tab;
  }

  appState(access: AgentAccess) {
    const tab = this.activeTab(access);
    const others = this.otherTabs(access);
    return {
      connected: !!tab,
      tabs: this.openTabs(access).length,
      activeTab: tab?.tab ?? null,
      // Kurviq is open here, but signed in with another account than the one that allowed the agent
      ...(others ? { otherAccountTabs: others } : {}),
      ...(tab ? tab.state : { current: null, dirty: false }),
    };
  }

  send(tab: Tab, command: any, timeoutMs?: number) {
    const id = this.hub.nextId();
    const type = String(command?.type ?? "");
    const wait = timeoutMs ?? this.hub.timeoutOf(type);
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          httpError(
            504,
            `The Kurviq tab did not answer within ${Math.round(wait / 1000)} s (${type || "command"}). It may be busy, or the browser may have paused it in the background. app_status shows what the tab is working on.`,
          ),
        );
      }, wait);
      this.pending.set(id, { resolve, reject, timer, tab });
      try {
        // with the app's build (the Worker's, not this server's): a tab running an older app says so instead of half-working
        const build = this.hub.appBuild;
        sendMessage(tab.ws, { type: "command", id, command, ...(build ? { build } : {}) });
      } catch {
        // the socket is closing already: no answer will come
        this.settle(id, httpError(409, "The Kurviq tab was closed before it got the command. Try again (another open tab takes it)."));
      }
    });
  }

  /** ends a waiting command with an error (its timer too) */
  settle(id: string, error: Error) {
    const entry = this.pending.get(id);
    if (entry) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  /** a message of a tab: its state, or the answer to a command */
  message(tab: Tab, message: any) {
    if (message.type === "state") {
      tab.state = { ...message.state };
      return;
    }
    if (message.type !== "result") {
      return;
    }
    const id = String(message.id);
    const entry = this.pending.get(id);
    // only the tab the command went to may answer it
    if (entry?.tab !== tab) {
      return;
    }
    if (message.ok) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve(message.result);
    } else {
      this.settle(id, httpError(422, message.error || "Command failed in the Kurviq tab"));
    }
  }

  /** a tab went: the commands it was working on get no answer, the agent hears it now */
  closed(tab: Tab) {
    this.tabs.delete(tab);
    for (const [id, entry] of this.pending) {
      if (entry.tab === tab) {
        this.settle(id, httpError(409, "The Kurviq tab was closed (or reloaded) while it worked on this. Check the scene with read_scene and try again."));
      }
    }
  }

  async flushTabs(access: AgentAccess, body: string) {
    const { name } = JSON.parse(body || "{}");
    const showing = this.openTabs(access).filter((tab) => tab.state.current === name);
    const active = this.activeTab(access);
    const targets = showing.length ? showing : [active].filter((tab): tab is Tab => !!tab);
    const results = [];
    for (const tab of targets) {
      try {
        results.push(await this.send(tab, { type: "flush", name }, FLUSH_TIMEOUT_MS)); // NOSONAR S9382: in order on purpose (flush tabs in order to preserve request and result order)
      } catch (error: any) {
        results.push({ error: error.message });
      }
    }
    return json(200, { tabs: targets.length, results });
  }

  async sceneApi(access: AgentAccess, method: string, pathname: string, headers: Headers, body: string) {
    const tab = this.tabFor(access);
    const forwarded: Record<string, string> = {};
    headers.forEach((value, key) => {
      if (key.startsWith("x-") || key === "content-type") {
        forwarded[key] = value;
      }
    });
    const answer = await this.send(tab, { type: "http", request: { method, path: pathname, headers: forwarded, body } });
    if (answer?.status >= 200 && answer.status < 300 && method !== "GET") {
      // the other tabs of this browser sync: an agent saved a scene
      for (const other of this.openTabs(access)) {
        if (other !== tab) {
          sendMessage(other.ws, { type: "scene-saved", source: "agent" });
        }
      }
    }
    return new Response(answer?.body ?? "", { status: answer?.status ?? 500, headers: answer?.headers ?? {} });
  }
}

export class PairingHub {
  private readonly pairings = new Map<string, Pairing>();
  private seq = 0;
  /** the app's build, as the Worker last said (none yet: commands go without, never refused as outdated) */
  appBuild = "";
  readonly appUrl: string;
  readonly timeoutOf: (type: string) => number;

  constructor({ appUrl, timeoutOf = commandTimeout }: HubOptions) {
    this.appUrl = appUrl;
    this.timeoutOf = timeoutOf;
  }

  /** the app build the Worker sends with a request (online/worker/serverState.ts APP_BUILD_HEADER) */
  noteAppBuild(value: string | null) {
    if (value && /^[0-9a-f]{7,40}$/.test(value)) {
      this.appBuild = value;
    }
  }

  nextId() {
    this.seq += 1;
    return String(this.seq);
  }

  notOpen(otherAccount = false) {
    return httpError(409, otherAccount ? otherAccountMessage(this.appUrl) : `Kurviq is not open in the user's browser. The agent works through the user's open Kurviq tab: ask the user to open ${this.appUrl} (in the browser where they allowed this agent) and keep the tab open.`);
  }

  private pairing(name: string) {
    let pairing = this.pairings.get(name);
    if (!pairing) {
      pairing = new Pairing(this);
      this.pairings.set(name, pairing);
    }
    return pairing;
  }

  /** a pairing nobody uses is dropped (no tabs, nothing waiting) */
  private dropIdle(name: string) {
    const pairing = this.pairings.get(name);
    if (pairing && !pairing.tabs.size && !pairing.pending.size) {
      this.pairings.delete(name);
    }
  }

  /** the open tabs of a pairing */
  tabCount(name: string) {
    return this.pairings.get(name)?.tabs.size ?? 0;
  }

  /** room for another tab of this pairing? */
  hasRoom(name: string) {
    return this.tabCount(name) < MAX_TABS;
  }

  /**
   * A tab's socket joins its pairing. Returns the handlers the socket's
   * events go to: message (text frames), close.
   */
  attach(name: string, ws: TabSocket, tabId: string, account: TabAccount, sid?: string) {
    const pairing = this.pairing(name);
    const tab: Tab = { ws, tab: tabId.slice(0, 40), account, ...(sid ? { sid } : {}), connectedAt: Date.now(), state: {}, receive: createReceiver() };
    pairing.tabs.add(tab);
    return {
      message: (raw: string) => {
        // keepalive pings are answered as they come
        if (raw === "ping") {
          ws.send("pong");
          return;
        }
        let message: any;
        try {
          message = tab.receive(raw);
        } catch {
          // malformed or oversized: not a Kurviq tab
          try {
            ws.close(1008, "invalid message");
          } catch {}
          return;
        }
        if (message) {
          pairing.message(tab, message);
        }
      },
      close: () => {
        pairing.closed(tab);
        this.dropIdle(name);
      },
    };
  }

  /** every open tab socket, of every pairing */
  private *allTabs() {
    for (const pairing of this.pairings.values()) {
      yield* pairing.tabs;
    }
  }

  /**
   * Closes the tab sockets of a session that ended (`sid`) or of an account
   * signed out everywhere (`account`): they come back with who is signed in now.
   */
  closeTabs({ sid, account }: { sid?: string; account?: string }, reason = "Signed out") {
    for (const tab of [...this.allTabs()]) { // NOSONAR S7747: a copy, closing a tab removes it from the maps looped over
      if ((sid && tab.sid === sid) || (account && tab.account === account)) {
        try {
          tab.ws.close(4401, reason);
        } catch {}
      }
    }
  }

  /** the sessions the open tab sockets were opened with (the hourly sweep asks which of them ended) */
  sessionIds() {
    const sids = new Set<string>();
    for (const tab of this.allTabs()) {
      if (tab.sid) {
        sids.add(tab.sid);
      }
    }
    return sids;
  }

  /**
   * The scenes server API of a pairing, as the MCP tools call it:
   * /api/app/state, /api/app/command, /api/app/flush, /api/scenes… Only
   * the tabs of the account that allowed the agent take part (tabServes).
   */
  async fetch(access: AgentAccess, pathname: string, init: RequestInit = {}): Promise<Response> {
    const name = access.pairing;
    const pairing = this.pairing(name);
    try {
      const url = new URL(pathname, "http://pairing"); // NOSONAR S5332: a parsing base for the path only, no request is made
      const method = (init.method ?? "GET").toUpperCase();
      const body = typeof init.body === "string" ? init.body : "";
      if (url.pathname === "/api/app/state") {
        return json(200, pairing.appState(access));
      }
      if (url.pathname === "/api/app/command" && method === "POST") {
        const command = JSON.parse(body || "{}");
        // no headless Excalidraw here: the agent's own work runs in the user's tab too
        const tab = pairing.tabFor(access, command.targetScene);
        return json(200, { ok: true, result: await pairing.send(tab, command) });
      }
      if (url.pathname === "/api/app/flush" && method === "POST") {
        return await pairing.flushTabs(access, body);
      }
      if (url.pathname.startsWith("/api/scenes")) {
        return await pairing.sceneApi(access, method, url.pathname + url.search, new Headers(init.headers), body);
      }
      return json(404, { error: "Not found" });
    } catch (error: any) {
      return json(error.status || 500, { error: error.message });
    } finally {
      this.dropIdle(name);
    }
  }
}
