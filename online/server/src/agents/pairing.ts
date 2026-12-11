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

type Tab = { ws: TabSocket; tab: string; connectedAt: number; state: TabState; receive: (raw: string) => any };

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

export type HubOptions = {
  /** the commit this server runs: commands carry it, a tab of another version says so */
  build: string;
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

  private openTabs() {
    return [...this.tabs].filter((tab) => tab.ws.readyState === OPEN);
  }

  /** the tab agents talk to: the visible, most recently focused one (or the one showing `scene`) */
  activeTab(scene?: string | null): Tab | null {
    const rank = (tab: Tab) => ({ visible: tab.state.visible, focusedAt: tab.state.focusedAt, connectedAt: tab.connectedAt });
    const pick = (onlyScene?: string | null): Tab | null =>
      bestTab(
        this.openTabs().filter((tab) => onlyScene === undefined || (tab.state.current ?? null) === onlyScene),
        rank,
      );
    return (scene === undefined ? null : pick(scene)) ?? pick();
  }

  appState() {
    const tab = this.activeTab();
    return {
      connected: !!tab,
      tabs: this.openTabs().length,
      activeTab: tab?.tab ?? null,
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
        // with this build: a tab running an older version says so instead of half-working
        sendMessage(tab.ws, { type: "command", id, command, build: this.hub.build });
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
    for (const [id, entry] of [...this.pending]) {
      if (entry.tab === tab) {
        this.settle(id, httpError(409, "The Kurviq tab was closed (or reloaded) while it worked on this. Check the scene with read_scene and try again."));
      }
    }
  }

  async flushTabs(body: string) {
    const { name } = JSON.parse(body || "{}");
    const showing = this.openTabs().filter((tab) => tab.state.current === name);
    const active = this.activeTab();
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

  async sceneApi(method: string, pathname: string, headers: Headers, body: string) {
    const tab = this.activeTab();
    if (!tab) {
      throw this.hub.notOpen();
    }
    const forwarded: Record<string, string> = {};
    headers.forEach((value, key) => {
      if (key.startsWith("x-") || key === "content-type") {
        forwarded[key] = value;
      }
    });
    const answer = await this.send(tab, { type: "http", request: { method, path: pathname, headers: forwarded, body } });
    if (answer?.status >= 200 && answer.status < 300 && method !== "GET") {
      // the other tabs of this browser sync: an agent saved a scene
      for (const other of this.openTabs()) {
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
  readonly build: string;
  readonly appUrl: string;
  readonly timeoutOf: (type: string) => number;

  constructor({ build, appUrl, timeoutOf = commandTimeout }: HubOptions) {
    this.build = build;
    this.appUrl = appUrl;
    this.timeoutOf = timeoutOf;
  }

  nextId() {
    this.seq += 1;
    return String(this.seq);
  }

  notOpen() {
    return httpError(
      409,
      `Kurviq is not open in the user's browser. The agent works through the user's open Kurviq tab: ask the user to open ${this.appUrl} (in the browser where they allowed this agent) and keep the tab open.`,
    );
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
  attach(name: string, ws: TabSocket, tabId: string) {
    const pairing = this.pairing(name);
    const tab: Tab = { ws, tab: tabId.slice(0, 40), connectedAt: Date.now(), state: {}, receive: createReceiver() };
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

  /**
   * The scenes server API of a pairing, as the MCP tools call it:
   * /api/app/state, /api/app/command, /api/app/flush, /api/scenes…
   */
  async fetch(name: string, pathname: string, init: RequestInit = {}): Promise<Response> {
    const pairing = this.pairing(name);
    try {
      const url = new URL(pathname, "http://pairing"); // NOSONAR S5332: a parsing base for the path only, no request is made
      const method = (init.method ?? "GET").toUpperCase();
      const body = typeof init.body === "string" ? init.body : "";
      if (url.pathname === "/api/app/state") {
        return json(200, pairing.appState());
      }
      if (url.pathname === "/api/app/command" && method === "POST") {
        const command = JSON.parse(body || "{}");
        // no headless Excalidraw here: the agent's own work runs in the user's tab too
        const tab = pairing.activeTab(command.targetScene);
        if (!tab) {
          throw this.notOpen();
        }
        return json(200, { ok: true, result: await pairing.send(tab, command) });
      }
      if (url.pathname === "/api/app/flush" && method === "POST") {
        return await pairing.flushTabs(body);
      }
      if (url.pathname.startsWith("/api/scenes")) {
        return await pairing.sceneApi(method, url.pathname + url.search, new Headers(init.headers), body);
      }
      return json(404, { error: "Not found" });
    } catch (error: any) {
      return json(error.status || 500, { error: error.message });
    } finally {
      this.dropIdle(name);
    }
  }
}
