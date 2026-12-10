// A tab's WebSocket into a scene's room: the protocol (concept, "Protocol"),
// one token bucket per connection, and the role checked on connect and by the
// room for every change.
//
// tab → room   hello {v, seq?}   update {batch}   preview {elements}
//              pointer {…}   selection {ids}   state {s}   ping
// room → tab   init   applied   refused {batch, reason}   presence {updates}
//              join {person}   leave {id}   access {role}   pong   reload

import { randomUUID } from "node:crypto";

import { colorOf, OLDEST_PROTOCOL, PROTOCOL } from "./room/room";
import { BatchRefused } from "./room/core";

import type { WebSocket } from "ws";

import type { Ctx } from "./api";
import type { Conn, Person, Room } from "./room/room";
import type { Role, UserRow } from "./store";

/** messages a connection may send: 60 a second, bursts of 200 */
export const BUCKET = { rate: 60, burst: 200 };
/** the largest message a tab may send (big batches come in parts) */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

export class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(
    private readonly rate: number,
    private readonly burst: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = burst;
    this.last = now();
  }
  take() {
    const now = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.rate);
    this.last = now;
    if (this.tokens < 1) {
      return false;
    }
    this.tokens -= 1;
    return true;
  }
}

/** a person as the others see them */
export const personOf = (connId: string, user: UserRow | null, role: Role): Person => ({
  id: connId,
  userId: user?.id ?? null,
  name: user ? user.name || user.email.split("@")[0] : "Guest",
  avatar: user?.avatar ?? null,
  color: colorOf(user?.id ?? connId),
  role,
});

export const attachSocket = (ctx: Ctx, room: Room, ws: WebSocket, user: UserRow | null, role: Role) => {
  const connId = randomUUID();
  const conn: Conn = {
    id: connId,
    person: personOf(connId, user, role),
    email: user?.email ?? null,
    send: (message) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(message));
      }
    },
    close: (code, reason) => ws.close(code, reason),
    isOpen: () => ws.readyState === ws.OPEN,
  };
  const bucket = new TokenBucket(BUCKET.rate, BUCKET.burst);
  let joined = false;

  ws.on("message", async (data, isBinary) => {
    if (isBinary || !bucket.take()) {
      ws.close(4429, "Too many messages");
      return;
    }
    let message: any;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    switch (message?.t) {
      case "ping":
        conn.send({ t: "pong" });
        return;
      case "hello": {
        if (joined) {
          return;
        }
        if (typeof message.v !== "number" || message.v < OLDEST_PROTOCOL) {
          conn.send({ t: "reload", reason: "Kurviq was updated" });
          ws.close(4426, "Kurviq was updated: reload");
          return;
        }
        joined = true;
        const since = typeof message.seq === "number" && Number.isInteger(message.seq) && message.seq >= 0 ? message.seq : null;
        await room.join(conn, since).catch(() => ws.close(1011, "Could not open the scene"));
        return;
      }
      case "update": {
        if (!joined) {
          return;
        }
        const batch = message.batch;
        try {
          await room.submit(batch, { by: user?.id ?? null, role: conn.person.role, email: conn.email, kind: message.agent === true ? "agent" : "user", origin: connId });
          // the sender learns of its batch through "applied" (or, sent twice, here)
          conn.send({ t: "ack", batch: batch?.id });
        } catch (error) {
          const reason = error instanceof BatchRefused ? error.reason : "The server could not store this change";
          conn.send({ t: "refused", batch: batch?.id ?? null, reason, retry: !(error instanceof BatchRefused) });
          if (!(error instanceof BatchRefused)) {
            console.error(`[live] ${room.sceneId}: ${(error as Error).message}`);
          }
        }
        return;
      }
      case "preview":
        if (joined) room.presence(connId, "preview", message.elements);
        return;
      case "pointer":
        if (joined) room.presence(connId, "pointer", cleanPointer(message));
        return;
      case "selection":
        if (joined) room.presence(connId, "selection", Array.isArray(message.ids) ? message.ids.filter((id: unknown) => typeof id === "string").slice(0, 500) : []);
        return;
      case "state":
        if (joined) room.presence(connId, "state", ["active", "idle", "away"].includes(message.s) ? message.s : "active");
        return;
      default:
        return;
    }
  });
  ws.on("close", () => room.leave(connId));
  ws.on("error", () => room.leave(connId));
  return conn;
};

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.round(value * 10) / 10 : 0);

const cleanPointer = (message: any) => ({
  x: num(message.x),
  y: num(message.y),
  tool: message.tool === "laser" ? "laser" : "pointer",
  button: message.button === "down" ? "down" : "up",
  ...(message.gone === true ? { gone: true } : {}),
});

export { PROTOCOL };
