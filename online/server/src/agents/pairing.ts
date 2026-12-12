// Agent pairings on the server (phase 6; before: the Worker's Durable Object
// online/worker/pairing.ts). A pairing is one browser that allowed agents
// (named by the hash of its agent key, never the key). The browser's Kurviq
// tabs are connected here with a WebSocket; the remote MCP's requests to "the
// scenes server" are answered here (app state) or by the most suitable tab
// (commands, /api/scenes…: the tab reads and saves with the user's sign-in).
//
// Server tabs (specs/2026-12-12-server-tab-concept.md §3): an account's tab
// in Kurviq's headless browser (./serverTabs.ts starts and stops it), one per
// account, attached here with the role "server". It serves an agent only when
// the agent's grant may work without an open tab (access.withoutTab), and only
// when no user tab of the agent's pairing is there that pinged within 45 s.
// One MCP request stays with the tab its first call picked (RequestPin).
//
// Nothing is stored: the open sockets and the commands waiting for an answer
// are all there is, in this process's memory (one server process). A restart
// closes the sockets; the tabs reconnect.

import { createReceiver, sendMessage } from "../../../../scenes-plugin/src/online/frames";
import { bestTab, commandTimeout, FLUSH_TIMEOUT_MS } from "../../../../scenes-mcp/tabRelay.mjs";
import { serverTabCommandRefusal } from "./serverTabCommands";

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

/**
 * sid: the session the tab's socket opened with (../sessions.ts sidOf; none signed out): the socket closes when it ends.
 * role "server": an account's server tab (no pairing; sid is its in-memory session's, ../serverTabSessions.ts).
 * lastSeen: its last message (tabs ping every 30 s); uploadAt: the last upload it took.
 */
type Tab = {
  ws: TabSocket;
  tab: string;
  account: TabAccount;
  sid?: string;
  role: "user" | "server";
  connectedAt: number;
  lastSeen: number;
  uploadAt: number;
  state: TabState;
  receive: (raw: string) => any;
};

/**
 * An agent reaches only the tabs of the account that allowed it: a grant of
 * account A never a tab signed in as B, a grant made signed out only signed-out tabs.
 */
export const tabServes = (tab: { account: TabAccount }, access: Pick<AgentAccess, "user">) => tab.account !== undefined && tab.account === (access.user ?? null);

/** a user tab that sent nothing for this long (a sleeping laptop) doesn't keep a server tab from serving */
export const PING_MS = 45_000;

/**
 * The tab one MCP request works with: set by its first call that needs a tab,
 * kept for every later call of the same request (ops of one tool never switch
 * browsers halfway through).
 */
export type RequestPin = { tab?: Tab | null };

/** the text when a request's tab went away (or another took over) between two of its calls */
export const TAB_CHANGED_MESSAGE = "The Kurviq tab this request worked with went away (closed, restarted, or the user opened Kurviq and it took over). Nothing more was done: try again.";

/** the start of the tab's answer when its app is older than Kurviq's (scenes-plugin/src/online/version.ts OUTDATED_MESSAGE) */
export const OUTDATED_PREFIX = "Kurviq in the user's browser was an older version than the server";

type Pending = {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  /** the tab the command was sent to, and the pairing it was sent for */
  tab: Tab;
  pairing: string;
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

/** the way to work without an open tab, for an agent bound to an account (concept §6) */
export const WITHOUT_TAB_HINT = "Or the user allows this agent to work without an open tab (for their own cloud scenes): Kurviq → Agents.";

/** what the hub asks of the server tabs (./serverTabs.ts); none: no server tabs */
export type ServerTabEvents = {
  /** a server tab's socket came (its session's account) */
  connected?: (account: string) => void;
  /** it went (closed, crashed, replaced) */
  closed?: (account: string) => void;
  /** a command went to it or came back from it */
  used?: (account: string) => void;
  /** it answered "outdated" (Kurviq was deployed): restarted; true when a new one is ready */
  outdated?: (account: string) => Promise<boolean>;
};

export type HubOptions = {
  /** Kurviq's address, named in the messages to agents */
  appUrl: string;
  /** command timeouts (tests shorten them) */
  timeoutOf?: (type: string) => number;
  /** the clock (tests) */
  now?: () => number;
  serverTabs?: ServerTabEvents;
};

const isOpen = (tab: Tab) => tab.ws.readyState === OPEN;

const rankOf = (tab: Tab) => ({ visible: tab.state.visible, focusedAt: tab.state.focusedAt, connectedAt: tab.connectedAt });

/** the best tab of `tabs`, preferring those showing `scene` (when asked) */
const pickOf = (tabs: Tab[], scene?: string | null): Tab | null => {
  const showing = scene === undefined ? [] : tabs.filter((tab) => (tab.state.current ?? null) === scene);
  return bestTab(showing, rankOf) ?? bestTab(tabs, rankOf);
};

/** one pairing: its tabs */
class Pairing {
  readonly tabs = new Set<Tab>();
}

export class PairingHub {
  private readonly pairings = new Map<string, Pairing>();
  /** the server tab of each account (role "server") */
  private readonly serverTabs = new Map<string, Tab>();
  /** commands waiting for an answer, of every tab */
  private readonly pending = new Map<string, Pending>();
  private seq = 0;
  /** the app's build, as the Worker last said (none yet: commands go without, never refused as outdated) */
  appBuild = "";
  readonly appUrl: string;
  readonly timeoutOf: (type: string) => number;
  private readonly now: () => number;
  private readonly events: ServerTabEvents;

  constructor({ appUrl, timeoutOf = commandTimeout, now = Date.now, serverTabs = {} }: HubOptions) {
    this.appUrl = appUrl;
    this.timeoutOf = timeoutOf;
    this.now = now;
    this.events = serverTabs;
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

  notOpen(otherAccount = false, access?: AgentAccess) {
    if (otherAccount) {
      return httpError(409, otherAccountMessage(this.appUrl));
    }
    const hint = access?.user && !access.withoutTab ? ` ${WITHOUT_TAB_HINT}` : "";
    return httpError(409, `Kurviq is not open in the user's browser. The agent works through the user's open Kurviq tab: ask the user to open ${this.appUrl} (in the browser where they allowed this agent) and keep the tab open.${hint}`);
  }

  private pairing(name: string) {
    let pairing = this.pairings.get(name);
    if (!pairing) {
      pairing = new Pairing();
      this.pairings.set(name, pairing);
    }
    return pairing;
  }

  /** a pairing nobody uses is dropped (no tabs, nothing waiting) */
  private dropIdle(name: string) {
    const pairing = this.pairings.get(name);
    if (pairing && !pairing.tabs.size && ![...this.pending.values()].some((entry) => entry.pairing === name)) {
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

  // ---------------------------------------------------------------------------
  // which tab serves an agent
  // ---------------------------------------------------------------------------

  /** the open user tabs of the agent's pairing that it may use (its account's) */
  private userTabs(access: AgentAccess) {
    return [...(this.pairings.get(access.pairing)?.tabs ?? [])].filter((tab) => isOpen(tab) && tabServes(tab, access));
  }

  /** a user tab that pinged recently enough to count (PING_MS) */
  private fresh(tab: Tab) {
    return this.now() - tab.lastSeen <= PING_MS;
  }

  /** the account's server tab, if this agent may use it (its grant may work without an open tab) */
  private serverTabFor(access: AgentAccess) {
    const tab = access.withoutTab && access.user ? this.serverTabs.get(access.user) : undefined;
    return tab && isOpen(tab) ? tab : null;
  }

  /**
   * The tabs that may serve this agent, best group first: user tabs that
   * pinged within PING_MS; else the account's server tab (if the agent may
   * use it); else the user tabs that didn't (as before server tabs).
   */
  private servingGroups(access: AgentAccess): Tab[][] {
    const users = this.userTabs(access);
    const fresh = users.filter((tab) => this.fresh(tab));
    const server = this.serverTabFor(access);
    const stale = users.filter((tab) => !fresh.includes(tab));
    return [fresh, server ? [server] : [], server ? [] : stale].filter((group) => group.length > 0);
  }

  /** every tab that may serve this agent now */
  private serving(access: AgentAccess) {
    return this.servingGroups(access).flat();
  }

  /** open tabs of other accounts (the agent can't use them; it hears why) */
  otherTabs(access: AgentAccess) {
    return [...(this.pairings.get(access.pairing)?.tabs ?? [])].filter((tab) => isOpen(tab) && !tabServes(tab, access)).length;
  }

  /** the tab agents talk to: of the best group, the visible, most recently focused one (or the one showing `scene`) */
  activeTab(access: AgentAccess, scene?: string | null): Tab | null {
    const [best] = this.servingGroups(access);
    return best ? pickOf(best, scene) : null;
  }

  /** the request's tab still serves this agent */
  private stillServes(tab: Tab, access: AgentAccess) {
    return isOpen(tab) && (tab.role === "server" ? this.serverTabs.get(tab.account ?? "") === tab && this.serverTabFor(access) === tab : this.userTabs(access).includes(tab));
  }

  /** the tab for a command (the request's, once it has one), or why there is none (409) */
  tabFor(access: AgentAccess, scene?: string | null, pin?: RequestPin): Tab {
    if (pin?.tab) {
      if (!this.stillServes(pin.tab, access)) {
        throw httpError(409, TAB_CHANGED_MESSAGE);
      }
      return pin.tab;
    }
    const tab = this.activeTab(access, scene);
    if (!tab) {
      throw this.notOpen(this.otherTabs(access) > 0, access);
    }
    if (pin) {
      pin.tab = tab;
    }
    return tab;
  }

  /** whether a server tab serves this agent now (no user tab that pinged: concept §3), for its tools' policy */
  servedByServerTab(access: AgentAccess, pin?: RequestPin) {
    const tab = pin?.tab ?? this.activeTab(access);
    return tab?.role === "server";
  }

  /** a tab serves this agent now (a user tab, or the server tab it may use) */
  hasServingTab(access: AgentAccess) {
    return this.serving(access).length > 0;
  }

  /** a fresh user tab of the agent's pairing serves it (the server tab is not needed) */
  hasFreshUserTab(access: AgentAccess) {
    return this.userTabs(access).some((tab) => this.fresh(tab));
  }

  appState(access: AgentAccess, pin?: RequestPin) {
    let tab = pin?.tab ?? null;
    if (tab && !this.stillServes(tab, access)) {
      tab = null;
    } else if (!tab) {
      tab = this.activeTab(access);
      if (pin && tab) {
        pin.tab = tab;
      }
    }
    const others = this.otherTabs(access);
    return {
      connected: !!tab,
      // user tabs only: a server tab is not the user's
      tabs: this.userTabs(access).length,
      activeTab: tab?.tab ?? null,
      ...(tab?.role === "server" ? { serverTab: true } : {}),
      // Kurviq is open here, but signed in with another account than the one that allowed the agent
      ...(others ? { otherAccountTabs: others } : {}),
      ...(tab ? tab.state : { current: null, dirty: false }),
    };
  }

  // ---------------------------------------------------------------------------
  // commands and answers
  // ---------------------------------------------------------------------------

  send(tab: Tab, command: any, timeoutMs?: number, pairing = "") {
    const id = this.nextId();
    const type = String(command?.type ?? "");
    const wait = timeoutMs ?? this.timeoutOf(type);
    if (type === "upload" || type === "upload-payload") {
      tab.uploadAt = this.now();
    }
    this.used(tab);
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
      this.pending.set(id, { resolve, reject, timer, tab, pairing });
      try {
        // with the app's build (the Worker's, not this server's): a tab running an older app says so instead of half-working
        const build = this.appBuild;
        sendMessage(tab.ws, { type: "command", id, command, ...(build ? { build } : {}) });
      } catch {
        // the socket is closing already: no answer will come
        this.settle(id, httpError(409, "The Kurviq tab was closed before it got the command. Try again (another open tab takes it)."));
      }
    });
  }

  private used(tab: Tab) {
    if (tab.role === "server" && tab.account) {
      this.events.used?.(tab.account);
    }
  }

  /** ends a waiting command with an error (its timer too) */
  private settle(id: string, error: Error) {
    const entry = this.pending.get(id);
    if (entry) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  /** a message of a tab: its state, or the answer to a command */
  private message(tab: Tab, message: any) {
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
    this.used(tab);
    if (message.ok) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve(message.result);
    } else {
      this.settle(id, httpError(422, message.error || "Command failed in the Kurviq tab"));
    }
  }

  /** a tab went: the commands it was working on get no answer, the agent hears it now */
  private closed(tab: Tab) {
    for (const [id, entry] of this.pending) {
      if (entry.tab === tab) {
        this.settle(id, httpError(409, "The Kurviq tab was closed (or reloaded) while it worked on this. Check the scene with read_scene and try again."));
      }
    }
  }

  /** the server tab has commands waiting for its answer */
  busy(account: string) {
    const tab = this.serverTabs.get(account);
    return !!tab && [...this.pending.values()].some((entry) => entry.tab === tab);
  }

  /** when the account's server tab last took an upload (0: never) */
  lastUpload(account: string) {
    return this.serverTabs.get(account)?.uploadAt ?? 0;
  }

  /** the account has a server tab connected */
  hasServerTab(account: string) {
    const tab = this.serverTabs.get(account);
    return !!tab && isOpen(tab);
  }

  // ---------------------------------------------------------------------------
  // sockets
  // ---------------------------------------------------------------------------

  /** the handlers a socket's events go to: message (text frames), close */
  private handlers(tab: Tab, onClose: () => void) {
    return {
      message: (raw: string) => {
        tab.lastSeen = this.now();
        // keepalive pings are answered as they come
        if (raw === "ping") {
          tab.ws.send("pong");
          return;
        }
        let message: any;
        try {
          message = tab.receive(raw);
        } catch {
          // malformed or oversized: not a Kurviq tab
          try {
            tab.ws.close(1008, "invalid message");
          } catch {}
          return;
        }
        if (message) {
          this.message(tab, message);
        }
      },
      close: () => {
        this.closed(tab);
        onClose();
      },
    };
  }

  private newTab(ws: TabSocket, tabId: string, account: TabAccount, role: Tab["role"], sid?: string): Tab {
    const at = this.now();
    return { ws, tab: tabId.slice(0, 40), account, role, ...(sid ? { sid } : {}), connectedAt: at, lastSeen: at, uploadAt: 0, state: {}, receive: createReceiver() };
  }

  /**
   * A tab's socket joins its pairing. Returns the handlers the socket's
   * events go to: message (text frames), close.
   */
  attach(name: string, ws: TabSocket, tabId: string, account: TabAccount, sid?: string) {
    const pairing = this.pairing(name);
    const tab = this.newTab(ws, tabId, account, "user", sid);
    pairing.tabs.add(tab);
    return this.handlers(tab, () => {
      pairing.tabs.delete(tab);
      this.dropIdle(name);
    });
  }

  /**
   * An account's server tab joins (role "server"; ../serverTabSessions.ts
   * says whose): a second socket of the same session replaces the first.
   */
  attachServer(account: string, ws: TabSocket, tabId = "server") {
    const before = this.serverTabs.get(account);
    const tab = this.newTab(ws, tabId, account, "server");
    this.serverTabs.set(account, tab);
    if (before) {
      this.closed(before);
      try {
        before.ws.close(4000, "Replaced");
      } catch {}
    }
    this.events.connected?.(account);
    return this.handlers(tab, () => {
      if (this.serverTabs.get(account) === tab) {
        this.serverTabs.delete(account);
        this.events.closed?.(account);
      }
    });
  }

  /** the account's server tab is stopped: its socket closes, its commands end now */
  closeServerTab(account: string, reason = "Stopped") {
    const tab = this.serverTabs.get(account);
    if (!tab) {
      return;
    }
    this.serverTabs.delete(account);
    this.closed(tab);
    try {
      tab.ws.close(4401, reason);
    } catch {}
  }

  /** every open tab socket, of every pairing, and the server tabs */
  private *allTabs() {
    for (const pairing of this.pairings.values()) {
      yield* pairing.tabs;
    }
    yield* this.serverTabs.values();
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

  /** a browser signed its agents out (its pairing revoked): its tabs' sockets close (they come back with the new key) */
  closePairing(name: string, reason = "Agents signed out") {
    for (const tab of [...(this.pairings.get(name)?.tabs ?? [])]) { // NOSONAR S7747: a copy, closing removes it
      try {
        tab.ws.close(4401, reason);
      } catch {}
    }
  }

  /** the sessions the open tab sockets were opened with (the hourly sweep asks which of them ended; server tabs have none) */
  sessionIds() {
    const sids = new Set<string>();
    for (const tab of this.allTabs()) {
      if (tab.sid && tab.role === "user") {
        sids.add(tab.sid);
      }
    }
    return sids;
  }

  // ---------------------------------------------------------------------------
  // the scenes server API of a pairing
  // ---------------------------------------------------------------------------

  private async command(access: AgentAccess, body: string, pin?: RequestPin) {
    const command = JSON.parse(body || "{}");
    const own = pin ?? {};
    const tab = this.tabFor(access, command.targetScene, own);
    const refusal = tab.role === "server" ? serverTabCommandRefusal(command) : null;
    if (refusal) {
      throw Object.assign(new Error(`${refusal} (the agent works on Kurviq's server: the user has no Kurviq tab open)`), { status: 403 });
    }
    try {
      return await this.send(tab, command, undefined, access.pairing);
    } catch (error: any) {
      // a server tab with an older app (Kurviq was deployed): a new one, and the command once more
      if (tab.role !== "server" || !tab.account || error?.status !== 422 || !String(error.message).startsWith(OUTDATED_PREFIX) || !this.events.outdated) {
        throw error;
      }
      if (!(await this.events.outdated(tab.account))) {
        throw error;
      }
      own.tab = null;
      return this.send(this.tabFor(access, command.targetScene, own), command, undefined, access.pairing);
    }
  }

  private async flushTabs(access: AgentAccess, body: string) {
    const { name } = JSON.parse(body || "{}");
    const serving = this.serving(access);
    const showing = serving.filter((tab) => tab.state.current === name);
    const active = this.activeTab(access);
    const targets = showing.length ? showing : [active].filter((tab): tab is Tab => !!tab);
    const results = [];
    for (const tab of targets) {
      try {
        results.push(await this.send(tab, { type: "flush", name }, FLUSH_TIMEOUT_MS, access.pairing)); // NOSONAR S9382: in order on purpose (flush tabs in order to preserve request and result order)
      } catch (error: any) {
        results.push({ error: error.message });
      }
    }
    return json(200, { tabs: targets.length, results });
  }

  private async sceneApi(access: AgentAccess, method: string, pathname: string, headers: Headers, body: string, pin?: RequestPin) {
    const tab = this.tabFor(access, undefined, pin);
    const forwarded: Record<string, string> = {};
    headers.forEach((value, key) => {
      if (key.startsWith("x-") || key === "content-type") {
        forwarded[key] = value;
      }
    });
    const answer = await this.send(tab, { type: "http", request: { method, path: pathname, headers: forwarded, body } }, undefined, access.pairing);
    if (answer?.status >= 200 && answer.status < 300 && method !== "GET") {
      // the other (user) tabs of this browser sync: an agent saved a scene (never the server tab: it has nothing to sync)
      for (const other of this.userTabs(access)) {
        if (other !== tab) {
          sendMessage(other.ws, { type: "scene-saved", source: "agent" });
        }
      }
    }
    return new Response(answer?.body ?? "", { status: answer?.status ?? 500, headers: answer?.headers ?? {} });
  }

  /**
   * The scenes server API of a pairing, as the MCP tools call it:
   * /api/app/state, /api/app/command, /api/app/flush, /api/scenes… Only
   * the tabs of the account that allowed the agent take part (tabServes),
   * and its server tab when the agent may use it. `pin`: the request's tab.
   */
  async fetch(access: AgentAccess, pathname: string, init: RequestInit = {}, pin?: RequestPin): Promise<Response> {
    const name = access.pairing;
    try {
      const url = new URL(pathname, "http://pairing"); // NOSONAR S5332: a parsing base for the path only, no request is made
      const method = (init.method ?? "GET").toUpperCase();
      const body = typeof init.body === "string" ? init.body : "";
      if (url.pathname === "/api/app/state") {
        return json(200, this.appState(access, pin));
      }
      if (url.pathname === "/api/app/command" && method === "POST") {
        // no headless Excalidraw here: the agent's own work runs in the user's tab (or the account's server tab) too
        return json(200, { ok: true, result: await this.command(access, body, pin) });
      }
      if (url.pathname === "/api/app/flush" && method === "POST") {
        return await this.flushTabs(access, body);
      }
      if (url.pathname.startsWith("/api/scenes")) {
        return await this.sceneApi(access, method, url.pathname + url.search, new Headers(init.headers), body, pin);
      }
      return json(404, { error: "Not found" });
    } catch (error: any) {
      return json(error.status || 500, { error: error.message });
    } finally {
      this.dropIdle(name);
    }
  }
}
