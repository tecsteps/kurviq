// Agents on the server (phase 6): the agent sign-in (./oauth.ts), the remote
// MCP (./mcp.ts) and the browsers' tabs connected to their pairing
// (./pairing.ts, the WebSocket /live/<key>). One hub per process: the
// pairings live in this process's memory. Server tabs (./serverTabs.ts) join
// with /live/server and their own cookie (../serverTabSessions.ts).

import path from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer } from "ws";

import { serverTabCookieName } from "../serverTabRoutes";
import { serverTabSessionOfToken } from "../serverTabSessions";
import { sessionOfRequest, sidOf } from "../sessions";
import { readCookie } from "../web";
import { setWidgetSource } from "./fsShim";
import { serverTabAccount } from "./grants";
import { handleMcpRoute } from "./mcp";
import { AGENT_KEY_RE, handleOAuth, pairingName } from "./oauth";
import { PairingHub, SocketCaps } from "./pairing";
import { httpTabsControl, ServerTabs } from "./serverTabs";

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import type { EdgeIdentity } from "../edge";
import type { StateCtx, WebHandler } from "../serverState";
import type { TabAccount } from "./pairing";

/** a tab's messages come in parts of at most ~1.5 MB (scenes-plugin/src/online/frames.ts) */
const MAX_FRAME_BYTES = 2 * 1024 * 1024;

const LIVE = /^\/live\/([^/?]+)$/;

let hub: PairingHub | null = null;
let tabs: ServerTabs | null = null;
let sockets: WebSocketServer | null = null;
const caps = new SocketCaps();

/** the process's pairings and server tabs (made on first use, with this server's build and address) */
export const hubOf = (ctx: StateCtx) => {
  if (!hub) {
    hub = new PairingHub({
      appUrl: ctx.config.publicOrigin,
      serverTabs: {
        connected: (account) => tabs?.connected(account),
        closed: (account) => tabs?.closed(account),
        used: (account) => tabs?.used(account),
        outdated: (account) => tabs?.restart(account) ?? Promise.resolve(false),
      },
    });
    const { config } = ctx;
    tabs = new ServerTabs({
      hub,
      control: config.tabsSecret ? httpTabsControl(config.tabsUrl, config.tabsSecret) : null,
      mode: config.serverTab ?? "off",
      owners: config.serverTabOwners ?? [],
      max: config.serverTabMax ?? 2,
      ...(config.serverTabIdleMs ? { idleMs: config.serverTabIdleMs } : {}),
      eligible: (userId) => serverTabAccount(ctx.sql, userId),
    });
    // the upstream tools' widget: next to the bundle, else Kurviq's static copy
    setWidgetSource(path.dirname(fileURLToPath(import.meta.url)), ctx.config.publicOrigin);
  }
  return hub;
};

/** the process's server tabs */
export const serverTabsOf = (ctx: StateCtx) => {
  hubOf(ctx);
  return tabs!;
};

/** the server tab of an account stops (signed out everywhere, the account deleted); none before the first use */
export const stopServerTab = (userId: string, reason = "ended") => tabs?.stop(userId, reason) ?? false;

/** the server tabs are checked again: one whose account has no live sign-in (or allowed grant) any more stops */
export const recheckServerTabs = () => tabs?.recheckAll() ?? Promise.resolve();

/** the tab sockets of a session that ended, or of an account signed out everywhere, close (none before the first pairing) */
export const closeAgentTabs = (which: { sid?: string; account?: string }) => hub?.closeTabs(which);

/** the sessions open tab sockets belong to (the hourly sweep) */
export const agentSessionIds = () => hub?.sessionIds() ?? new Set<string>();

/** /oauth/*, /.well-known/oauth-*, /mcp… : null for other requests */
export const handleAgentRoutes: WebHandler = async (request, ctx) => (await handleOAuth(request, ctx)) ?? handleMcpRoute(request, ctx, hubOf(ctx), serverTabsOf(ctx));

/** the sign-in from before the switch (../signIn.ts LEGACY_COOKIE): taken over at the tab's next token request */
const LEGACY_COOKIE = "kq_google";

/** what the server knows of a tab's sign-in: its account (TabAccount), the session's id and who it is */
export type TabSession = { account: TabAccount; sid?: string; sub?: string; email?: string };

/**
 * The account of a tab's socket, from the session its cookie names (never
 * from what the tab says): the account's id; null signed out; undefined
 * not known (a sign-in from before the switch not taken over yet), and no
 * agent reaches such a tab. The tab reconnects when its sign-in changes
 * (scenes-plugin/src/online/pairing.ts linkId). Throws when the database
 * can't be asked (the upgrade is refused, the tab tries again).
 */
export const tabSessionOf = async (ctx: StateCtx, cookie: string | undefined): Promise<TabSession> => {
  const request = new Request(ctx.config.publicOrigin, { headers: cookie ? { Cookie: cookie } : {} });
  const session = await sessionOfRequest(ctx.sql, request, ctx.config.publicOrigin);
  if (session) {
    return { account: session.user.id, sid: sidOf(session.idHash), sub: session.user.sub, email: session.user.email };
  }
  return { account: readCookie(request, LEGACY_COOKIE) ? undefined : null };
};

export const tabAccountOf = async (ctx: StateCtx, cookie: string | undefined): Promise<TabAccount> => (await tabSessionOf(ctx, cookie)).account;

/** what a tab that expects to be signed out sends (scenes-plugin/src/online/pairing.ts expectedAccount) */
export const EXPECT_SIGNED_OUT = "signed-out";

/**
 * The account the tab expects (`expect`: its Google id or address, or
 * "signed-out") against the session's: false when they disagree (an expired
 * or revoked sign-in the tab hasn't noticed). A tab that names nothing (an
 * older app) keeps its account, but signed out it reaches no agent: being
 * signed out needs the tab's explicit word.
 */
export const agreedAccount = (session: TabSession, expect: string | null): { ok: true; account: TabAccount } | { ok: false } => {
  if (expect === null) {
    return { ok: true, account: session.account === null ? undefined : session.account };
  }
  if (expect === EXPECT_SIGNED_OUT) {
    return session.account === null ? { ok: true, account: null } : { ok: false };
  }
  const same = !!session.account && (expect === session.sub || expect.toLowerCase() === session.email?.toLowerCase());
  return same ? { ok: true, account: session.account } : { ok: false };
};

/** tabAccountOf could not tell (the database not reachable right now) */
const UNKNOWN: unique symbol = Symbol("unknown");

const refuse = (socket: Duplex, status: number, text: string) => {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
};

/**
 * /live/server: a server tab's pairing socket, with its own cookie (no key, no
 * `expect`): its session (in memory) names the account; a second socket of
 * the same session replaces the first.
 */
const serverTabUpgrade = async (ctx: StateCtx, req: IncomingMessage, socket: Duplex, head: Buffer, identity: () => Promise<EdgeIdentity | null>) => {
  const id = await identity();
  if (!id) {
    refuse(socket, 401, "Unauthorized");
    return;
  }
  if (req.headers.origin !== ctx.config.publicOrigin) {
    refuse(socket, 403, "Forbidden");
    return;
  }
  const request = new Request(ctx.config.publicOrigin, { headers: req.headers.cookie ? { Cookie: req.headers.cookie } : {} });
  const session = serverTabSessionOfToken(readCookie(request, serverTabCookieName(ctx.config.publicOrigin)));
  const server = serverTabsOf(ctx);
  if (!session || !server.accounts().includes(session.user)) {
    refuse(socket, 401, "Unauthorized");
    return;
  }
  const release = caps.take(id.ip || "unknown");
  if (!release) {
    refuse(socket, 429, "Too Many Requests");
    return;
  }
  socket.once("close", release);
  sockets ??= new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const pairings = hubOf(ctx);
  sockets.handleUpgrade(req, socket, head, (ws) => {
    ws.once("close", release);
    const tab = pairings.attachServer(session.user, ws);
    ws.on("message", (data, binary) => {
      if (!binary) {
        tab.message(data.toString());
      }
    });
    ws.on("close", () => tab.close());
    ws.on("error", () => ws.terminate());
  });
};

/** the WebSocket of a Kurviq tab to its agent pairing (/live/<key>): true when it was this route (answered or refused) */
export const agentUpgrade = async (
  ctx: StateCtx,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  identity: () => Promise<EdgeIdentity | null>,
): Promise<boolean> => {
  const url = new URL(req.url ?? "/", ctx.config.publicOrigin);
  if (url.pathname === "/live/server") {
    await serverTabUpgrade(ctx, req, socket, head, identity);
    return true;
  }
  const live = LIVE.exec(url.pathname);
  if (!live) {
    return false;
  }
  const id = await identity();
  if (!id) {
    refuse(socket, 401, "Unauthorized");
    return true;
  }
  if (!AGENT_KEY_RE.test(live[1])) {
    refuse(socket, 404, "Not Found");
    return true;
  }
  // only Kurviq's own pages (browsers always send Origin with a WebSocket)
  if (req.headers.origin !== ctx.config.publicOrigin) {
    refuse(socket, 403, "Forbidden");
    return true;
  }
  const pairings = hubOf(ctx);
  const name = await pairingName(live[1]);
  const session = await tabSessionOf(ctx, req.headers.cookie).catch((): typeof UNKNOWN => UNKNOWN);
  if (session === UNKNOWN) {
    // never a socket with an account that stays unknown (no agent would reach it, nothing makes it reconnect): the tab tries again
    refuse(socket, 503, "Service Unavailable");
    return true;
  }
  const agreed = agreedAccount(session, url.searchParams.get("expect"));
  if (!agreed.ok) {
    // the tab thinks it is someone else (signed in or out) than its session says: it asks who it is and comes back
    refuse(socket, 409, "Conflict");
    return true;
  }
  const release = pairings.hasRoom(name) ? caps.take(id.ip || "unknown") : null;
  if (!release) {
    refuse(socket, 429, "Too Many Requests");
    return true;
  }
  socket.once("close", release);
  sockets ??= new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  sockets.handleUpgrade(req, socket, head, (ws) => {
    ws.once("close", release);
    const tab = pairings.attach(name, ws, url.searchParams.get("tab") || crypto.randomUUID(), agreed.account, session.sid);
    ws.on("message", (data, binary) => {
      if (!binary) {
        tab.message(data.toString());
      }
    });
    ws.on("close", () => tab.close());
    ws.on("error", () => ws.terminate());
  });
  return true;
};
