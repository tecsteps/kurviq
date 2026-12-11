// Agents on the server (phase 6): the agent sign-in (./oauth.ts), the remote
// MCP (./mcp.ts) and the browsers' tabs connected to their pairing
// (./pairing.ts, the WebSocket /live/<key>). One hub per process: the
// pairings live in this process's memory.

import path from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer } from "ws";

import { setWidgetSource } from "./fsShim";
import { handleMcpRoute } from "./mcp";
import { AGENT_KEY_RE, handleOAuth, pairingName } from "./oauth";
import { PairingHub, SocketCaps } from "./pairing";

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import type { EdgeIdentity } from "../edge";
import type { StateCtx, WebHandler } from "../serverState";

/** a tab's messages come in parts of at most ~1.5 MB (scenes-plugin/src/online/frames.ts) */
const MAX_FRAME_BYTES = 2 * 1024 * 1024;

const LIVE = /^\/live\/([^/?]+)$/;

let hub: PairingHub | null = null;
let sockets: WebSocketServer | null = null;
const caps = new SocketCaps();

/** the process's pairings (made on first use, with this server's build and address) */
export const hubOf = (ctx: StateCtx) => {
  if (!hub) {
    hub = new PairingHub({ build: ctx.config.build, appUrl: ctx.config.publicOrigin });
    // the upstream tools' widget: next to the bundle, else Kurviq's static copy
    setWidgetSource(path.dirname(fileURLToPath(import.meta.url)), ctx.config.publicOrigin);
  }
  return hub;
};

/** /oauth/*, /.well-known/oauth-*, /mcp… : null for other requests */
export const handleAgentRoutes: WebHandler = async (request, ctx) => (await handleOAuth(request, ctx)) ?? handleMcpRoute(request, ctx, hubOf(ctx));

const refuse = (socket: Duplex, status: number, text: string) => {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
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
  const release = pairings.hasRoom(name) ? caps.take(id.ip || "unknown") : null;
  if (!release) {
    refuse(socket, 429, "Too Many Requests");
    return true;
  }
  socket.once("close", release);
  sockets ??= new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  sockets.handleUpgrade(req, socket, head, (ws) => {
    ws.once("close", release);
    const tab = pairings.attach(name, ws, url.searchParams.get("tab") || crypto.randomUUID());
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
