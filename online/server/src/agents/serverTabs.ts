// Server tabs (specs/2026-12-12-server-tab-concept.md §3): an agent whose grant
// may work without an open tab, with no user tab there, gets the account's
// own cloud scenes through a Kurviq tab in the headless browser on Kurviq's
// server (the tabs service, online/tabs, its control API at TABS_URL). This
// starts and stops those tabs; the hub (./pairing.ts) relays to them.
//
// - one per account, at most SERVER_TAB_MAX in all; a start per account at a
//   time (the requests asking meanwhile wait for the same start), its slot
//   reserved while it starts; a failed start is not tried again for a minute
// - full: the least recently used idle tab (≥ 1 min, nothing waiting, no upload
//   in the last 10 min) makes room; else "busy"
// - started only for an account that agreed to the cloud terms, still has a
//   live sign-in (./grants.ts liveSignIn), has a grant allowed without a tab,
//   and SERVER_TAB allows it (off | owner | on)
// - ends: idle 10 min, its socket gone 30 s, the switch off or the grant
//   revoked (and no other grant of the account allowed), the last live
//   sign-in ended, signed out everywhere, the account deleted; an outdated app
//   restarts it. Stopping removes its session at once (../serverTabSessions.ts),
//   tells the tabs service, and ends its waiting commands.
//
// Statistics (no data about people): server_tabs started | busy | failed | crashed.

import { createHash, randomBytes, randomUUID } from "node:crypto";

import { logSafe } from "../http";
import { addServerTabSession, removeServerTabSession } from "../serverTabSessions";
import { countStat } from "../stats";

import type { AgentAccess } from "./oauth";
import type { PairingHub } from "./pairing";

export type ServerTabMode = "off" | "owner" | "on";

/** the tabs service's control API (online/tabs; the contract's interface 1) */
export type TabsControl = {
  /** "ok" (opened), "busy" (the service is at its own limit), "exists", "failed" */
  open: (id: string, cookie: string, email: string) => Promise<"ok" | "busy" | "exists" | "failed">;
  close: (id: string) => Promise<void>;
  reset: () => Promise<void>;
};

/** how long the tabs service may take to open a tab (it answers once the page loaded, at most 20 s) */
export const OPEN_TIMEOUT_MS = 30_000;

/** the control API over HTTP: bearer TABS_SECRET */
export const httpTabsControl = (base: string, secret: string, fetchFn: typeof fetch = fetch): TabsControl => {
  const call = (method: string, path: string, body?: unknown, timeoutMs = 10_000) =>
    fetchFn(new URL(path, base).toString(), {
      method,
      headers: { Authorization: `Bearer ${secret}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  return {
    open: async (id, cookie, email) => {
      try {
        const res = await call("POST", "/tabs", { id, cookie, seed: { email } }, OPEN_TIMEOUT_MS);
        if (res.status === 201) {
          return "ok";
        }
        if (res.status === 503) {
          return "busy";
        }
        return res.status === 409 ? "exists" : "failed";
      } catch {
        return "failed";
      }
    },
    close: async (id) => {
      await call("DELETE", `/tabs/${encodeURIComponent(id)}`).catch(() => undefined);
    },
    reset: async () => {
      await call("DELETE", "/tabs").catch(() => undefined);
    },
  };
};

/** what ensure answers: a tab serves now; it is starting (try again shortly); full; its start failed; not for this agent */
export type EnsureResult = "ready" | "starting" | "busy" | "failed" | "unavailable";

/** the account a server tab is for, as its session needs it */
export type TabAccountRow = { id: string; sub: string; email: string; name: string | null; avatar: string | null };

export type ServerTabsOptions = {
  hub: PairingHub;
  control: TabsControl | null;
  mode: ServerTabMode;
  /** SERVER_TAB "owner": these accounts' emails (lower case) */
  owners?: readonly string[];
  max?: number;
  /** the account, if it may have a server tab now (consent, live sign-in, a grant allowed without a tab); null: not */
  eligible: (userId: string) => Promise<TabAccountRow | null>;
  now?: () => number;
  idleMs?: number;
  goneMs?: number;
  /** a failed start isn't tried again for this long */
  failedMs?: number;
  /** how long a started tab may take to connect its socket */
  connectMs?: number;
  /** idle a tab must be (at least) to make room for another account's */
  evictIdleMs?: number;
  /** a tab that took an upload this recently is never evicted */
  uploadKeepMs?: number;
};

type Entry = {
  user: string;
  sid: string;
  tabId: string;
  state: "starting" | "running";
  lastUsed: number;
  ready: Promise<boolean>;
  settle: (ok: boolean) => void;
  connectTimer?: ReturnType<typeof setTimeout>;
  goneTimer?: ReturnType<typeof setTimeout>;
  /** its socket went and isn't back yet (a Worker deploy, a network blip): settled when it is (true) or the tab stops (false) */
  back?: { promise: Promise<boolean>; settle: (ok: boolean) => void };
};

const MINUTE = 60_000;

export class ServerTabs {
  private readonly entries = new Map<string, Entry>();
  /** starts being decided (one per account at a time) */
  private readonly deciding = new Map<string, Promise<EnsureResult>>();
  private readonly failedAt = new Map<string, number>();
  private readonly opts: Required<Omit<ServerTabsOptions, "control" | "owners">> & Pick<ServerTabsOptions, "control" | "owners">;
  private idleTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ServerTabsOptions) {
    this.opts = {
      max: 2,
      now: Date.now,
      idleMs: 10 * MINUTE,
      goneMs: 30_000,
      failedMs: MINUTE,
      connectMs: 45_000,
      evictIdleMs: MINUTE,
      uploadKeepMs: 10 * MINUTE,
      ...options,
    };
  }

  /** server tabs can start at all (the switch, the tabs service) */
  get enabled() {
    return this.opts.mode !== "off" && !!this.opts.control;
  }

  /** how many there are (starting or running) */
  get size() {
    return this.entries.size;
  }

  /** the account's server tab is running (connected) */
  running(userId: string) {
    return this.entries.get(userId)?.state === "running";
  }

  private allowsEmail(email: string) {
    return this.opts.mode === "on" || (this.opts.mode === "owner" && (this.opts.owners ?? []).includes(email.trim().toLowerCase()));
  }

  /**
   * A server tab for this agent's account, if it may have one: "ready" when
   * one serves now, else started (or joined while it starts) and waited for at
   * most `waitMs`. Never for an agent whose grant isn't allowed without a tab.
   */
  async ensure(access: AgentAccess, waitMs = 0): Promise<EnsureResult> {
    if (!this.enabled || !access.withoutTab || !access.user || access.legacy) {
      return "unavailable";
    }
    const user = access.user;
    const entry = this.entries.get(user);
    if (entry) {
      entry.lastUsed = this.opts.now();
      if (entry.state !== "running") {
        return this.waitFor(entry, waitMs);
      }
      // running, but its socket is away for a moment: waited for like a start (never "not open" meanwhile)
      return entry.back && !this.opts.hub.hasServerTab(user) ? this.waitFor({ ready: entry.back.promise }, waitMs) : "ready";
    }
    let deciding = this.deciding.get(user);
    if (!deciding) {
      deciding = this.decide(user).finally(() => this.deciding.delete(user));
      this.deciding.set(user, deciding);
    }
    const decided = await deciding;
    const started = this.entries.get(user);
    return decided === "starting" && started ? this.waitFor(started, waitMs) : decided;
  }

  private async waitFor(entry: Pick<Entry, "ready">, waitMs: number): Promise<EnsureResult> {
    if (waitMs <= 0) {
      return "starting";
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), waitMs);
    });
    const ok = await Promise.race([entry.ready, timeout]);
    clearTimeout(timer);
    if (ok === "timeout") {
      return "starting";
    }
    return ok ? "ready" : "failed";
  }

  /** whether (and then: starts) the account's server tab */
  private async decide(user: string): Promise<EnsureResult> {
    const failed = this.failedAt.get(user);
    if (failed !== undefined && this.opts.now() - failed < this.opts.failedMs) {
      return "failed";
    }
    const account = await this.opts.eligible(user).catch(() => null);
    if (!account || !this.allowsEmail(account.email)) {
      return "unavailable";
    }
    if (this.entries.has(user)) {
      return "starting";
    }
    if (this.entries.size >= this.opts.max && !this.evictOne()) {
      countStat("server_tabs", "busy");
      return "busy";
    }
    this.start(account);
    return "starting";
  }

  /** the least recently used idle tab makes room; false: none may */
  private evictOne() {
    const now = this.opts.now();
    const idle = [...this.entries.values()]
      .filter((entry) => entry.state === "running" && now - entry.lastUsed >= this.opts.evictIdleMs && !this.opts.hub.busy(entry.user) && now - this.opts.hub.lastUpload(entry.user) >= this.opts.uploadKeepMs)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    const [oldest] = idle;
    if (!oldest) {
      return false;
    }
    this.stop(oldest.user, "evicted");
    return true;
  }

  /** the slot is taken now (synchronously), the tab opened in the background */
  private start(account: TabAccountRow) {
    const token = randomBytes(32).toString("base64url");
    const sid = createHash("sha256").update(token, "utf8").digest("hex");
    let settle!: (ok: boolean) => void;
    const ready = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    const entry: Entry = { user: account.id, sid, tabId: `st-${randomUUID()}`, state: "starting", lastUsed: this.opts.now(), ready, settle };
    this.entries.set(account.id, entry);
    addServerTabSession({ sid, user: account.id, sub: account.sub, email: account.email, name: account.name, avatar: account.avatar, startedAt: this.opts.now() });
    this.ensureIdleTimer();
    void this.open(entry, token, account.email);
  }

  private async open(entry: Entry, token: string, email: string) {
    let answer = await this.opts.control!.open(entry.tabId, token, email);
    if (answer === "exists") {
      // a tab of that id left over: closed, and opened again once
      await this.opts.control!.close(entry.tabId);
      answer = await this.opts.control!.open(entry.tabId, token, email);
    }
    if (this.entries.get(entry.user) !== entry) {
      // stopped while it opened
      await this.opts.control!.close(entry.tabId);
      return;
    }
    if (answer !== "ok") {
      countStat("server_tabs", answer === "busy" ? "busy" : "failed");
      this.failed(entry);
      return;
    }
    if (entry.state === "starting") {
      entry.connectTimer = setTimeout(() => {
        if (this.entries.get(entry.user) === entry && entry.state === "starting") {
          countStat("server_tabs", "failed");
          this.failed(entry);
        }
      }, this.opts.connectMs);
      entry.connectTimer.unref?.();
    }
  }

  private failed(entry: Entry) {
    this.failedAt.set(entry.user, this.opts.now());
    this.stop(entry.user, "failed");
  }

  /** the hub: the account's server tab connected its socket */
  connected(userId: string) {
    const entry = this.entries.get(userId);
    if (!entry) {
      return;
    }
    clearTimeout(entry.goneTimer);
    clearTimeout(entry.connectTimer);
    entry.goneTimer = undefined;
    entry.back?.settle(true);
    entry.back = undefined;
    if (entry.state === "starting") {
      entry.state = "running";
      countStat("server_tabs", "started");
      this.failedAt.delete(userId);
    }
    entry.lastUsed = this.opts.now();
    entry.settle(true);
  }

  /** the hub: its socket went; not back within goneMs: stopped (counted as crashed) */
  closed(userId: string) {
    const entry = this.entries.get(userId);
    if (entry?.state !== "running") {
      return;
    }
    clearTimeout(entry.goneTimer);
    if (!entry.back) {
      let settle!: (ok: boolean) => void;
      const promise = new Promise<boolean>((resolve) => {
        settle = resolve;
      });
      entry.back = { promise, settle };
    }
    entry.goneTimer = setTimeout(() => {
      if (this.entries.get(userId) === entry && !this.opts.hub.hasServerTab(userId)) {
        countStat("server_tabs", "crashed");
        this.stop(userId, "gone");
      }
    }, this.opts.goneMs);
    entry.goneTimer.unref?.();
  }

  /** the hub: a command went to it or came back */
  used(userId: string) {
    const entry = this.entries.get(userId);
    if (entry) {
      entry.lastUsed = this.opts.now();
    }
  }

  /** the tab answered "outdated" (a new app was deployed): a new one; true when it serves */
  async restart(userId: string, waitMs = 20_000): Promise<boolean> {
    const before = this.entries.get(userId);
    if (!before) {
      return false;
    }
    this.stop(userId, "outdated");
    const account = await this.opts.eligible(userId).catch(() => null);
    if (!account || !this.allowsEmail(account.email) || this.entries.has(userId)) {
      return false;
    }
    this.start(account);
    const entry = this.entries.get(userId);
    return !!entry && (await this.waitFor(entry, waitMs)) === "ready";
  }

  /**
   * Stops the account's server tab: its session is refused everywhere at
   * once, the tabs service closes it, its waiting commands end.
   */
  stop(userId: string, reason = "stopped") {
    const entry = this.entries.get(userId);
    if (!entry) {
      return false;
    }
    this.entries.delete(userId);
    clearTimeout(entry.connectTimer);
    clearTimeout(entry.goneTimer);
    removeServerTabSession(entry.sid);
    this.opts.hub.closeServerTab(userId, reason === "idle" ? "Idle" : "Stopped");
    entry.settle(false);
    entry.back?.settle(false);
    this.opts.control?.close(entry.tabId).catch(() => undefined);
    if (!this.entries.size && this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    return true;
  }

  /** the accounts with a server tab (starting or running) */
  accounts() {
    return [...this.entries.keys()];
  }

  /** after a change of the account's grants, sign-ins or consent: stopped unless it may still have one */
  async recheck(userId: string) {
    if (!this.entries.has(userId)) {
      return;
    }
    const account = await this.opts.eligible(userId).catch(() => null);
    if (!account || !this.allowsEmail(account.email)) {
      this.stop(userId, "ended");
    }
  }

  /** every running server tab rechecked (a session ended somewhere: maybe an account's last live sign-in) */
  async recheckAll() {
    for (const userId of this.accounts()) {
      await this.recheck(userId); // NOSONAR S9382: a few tabs, one after the other
    }
  }

  /** idle ones stopped (nothing waiting, no use for idleMs) */
  sweepIdle() {
    const now = this.opts.now();
    for (const entry of [...this.entries.values()]) { // NOSONAR S7747: a copy, stopping a tab removes it from this map
      if (entry.state === "running" && now - entry.lastUsed >= this.opts.idleMs && !this.opts.hub.busy(entry.user)) {
        this.stop(entry.user, "idle");
      }
    }
  }

  private ensureIdleTimer() {
    if (this.idleTimer) {
      return;
    }
    this.idleTimer = setInterval(() => this.sweepIdle(), Math.min(30_000, this.opts.idleMs));
    this.idleTimer.unref?.();
  }

  /** the app starts: the tabs service drops every tab of the process before (their sessions are gone anyway) */
  async reset() {
    await this.opts.control?.reset().catch((error) => console.error(`[server-tabs] reset: ${logSafe((error as Error).message)}`));
  }

  /** stop everything (process end, tests) */
  stopAll() {
    for (const userId of this.accounts()) {
      this.stop(userId, "stopped");
    }
  }
}
