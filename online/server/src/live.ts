// A tab's WebSocket into a scene's room: the protocol (concept, "Protocol"),
// one token bucket per connection, and the role checked on connect and by the
// room for every change.
//
// tab → room   hello {v, seq?, pending?}   update {batch, agent?}   preview {elements}
//              pointer {…}   selection {ids}   state {s}   viewport {…}   ping
// room → tab   init {…, landed}   applied   refused {batch, reason, retry, busy?}   presence {updates}
//              join {person}   leave {id}   access {role}   pong   reload
//
// `pending`: the tab's batches it has no answer to (a lost connection, a
// reload); `landed`: those the room has (the rest never arrived).
//
// `refused` with `retry: true`: nothing was stored (or it is not known), the
// tab sends it again on a new connection after a backoff, as after a lost
// one. `busy: true` among those: the room's queue was full
// (./room/queueLimits.ts), the server is overloaded.
//
// `agent: true` on an update: an agent made this change through the sending
// tab (edit_scene). It is stored as an agent's (kind "agent"), and its
// "applied" names the agent (`agentOf`: labelled with the sender's name as the
// server knows it), so the others show it as a collaborator of its own with a
// highlight on what it changed. The tab can only mark its own changes.

import { randomUUID } from "node:crypto";

import { allowed, refusalOf } from "./access";
import { logSafe } from "./http";
import { colorOf, OLDEST_PROTOCOL } from "./room/room";
import { BatchRefused } from "./room/core";
import { RoomBusy } from "./room/queueLimits";
import { sceneJoined } from "./stats";

import type { WebSocket } from "ws";

import type { Conn, Person, PresenceKind, Room, RoomAgent } from "./room/room";
import type { Role, UserRow } from "./store";

/** messages a connection may send: 60 a second, bursts of 200 */
export const BUCKET = { rate: 60, burst: 200 };
/** the largest message a tab may send (big batches come in parts) */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** a socket that hasn't said hello by then is closed (it holds no room, and its access is read only when it joins) */
export const HELLO_MS = 10_000;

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

/** an agent's colour (Kurviq's AI purple), the same for every agent */
export const AGENT_COLOR = "#7048e8";

/** the longest first name in an agent's label, in UTF-16 units (the label stays under the tab's AGENT_NAME_MAX, 80) */
export const AGENT_FIRST_NAME_MAX = 40;

/** the first word of a name ("Fabian Wesner" → "Fabian"), at most AGENT_FIRST_NAME_MAX UTF-16 units, never half a character */
const firstName = (name: string) => {
  let out = "";
  for (const char of name.trim().split(/\s+/)[0] || "someone") {
    if (out.length + char.length > AGENT_FIRST_NAME_MAX) {
      break;
    }
    out += char;
  }
  return out;
};

/**
 * The agent working through a person's tab, as the others see it: its own
 * collaborator id (per connection), labelled with the person's name as the
 * server knows it (never a name the tab sends).
 */
export const agentOf = (person: Person): RoomAgent => ({ id: `${person.id}:agent`, name: `Agent (for ${firstName(person.name)})`, color: AGENT_COLOR });

/**
 * An agent's whole-scene save through the REST API (edit_scene of a scene
 * not live in the agent's tab, ./api.ts saveWhole): the room's tabs see it
 * like an agent working through a tab, labelled from the account. Its
 * `origin` is the account's (`api-<user id>`), never a connection's, so every
 * tab in the room shows it, the account's own included.
 */
export const restAgentOf = (user: UserRow): { origin: string; agent: RoomAgent } => {
  const origin = `api-${user.id}`;
  return { origin, agent: agentOf(personOf(origin, user, "write")) };
};

/**
 * A socket into a scene's room. `roomOf` names the scene's room when the tab
 * says hello (the one open then: a room dropped or unloaded since the socket
 * opened is never joined); the room reads the tab's access again as it joins.
 */
export const attachSocket = (roomOf: () => Room, ws: WebSocket, user: UserRow | null, role: Role, helloMs = HELLO_MS) => {
  const connId = randomUUID();
  const conn: Conn = {
    id: connId,
    person: personOf(connId, user, role),
    email: user?.email ?? null,
    send: (message, frame) => {
      if (ws.readyState === ws.OPEN) {
        // a shared frame goes as it is (a text frame, never binary)
        ws.send(frame ?? JSON.stringify(message), { binary: false });
      }
    },
    close: (code, reason) => ws.close(code, reason),
    isOpen: () => ws.readyState === ws.OPEN,
  };
  const bucket = new TokenBucket(BUCKET.rate, BUCKET.burst);
  let joined = false;
  let room: Room | null = null;
  const helloTimer = setTimeout(() => {
    if (!joined) {
      ws.close(4408, "No hello");
    }
  }, helloMs);
  helloTimer.unref?.();

  const hello = async (message: any) => {
    if (joined) {
      return;
    }
    if (typeof message.v !== "number" || message.v < OLDEST_PROTOCOL) {
      conn.send({ t: "reload", reason: "Kurviq was updated" });
      ws.close(4426, "Kurviq was updated: reload");
      return;
    }
    joined = true;
    clearTimeout(helloTimer);
    room = roomOf();
    const joining = room;
    await joining.join(conn, sinceOf(message.seq), pendingOf(message.pending)).then(() => sceneJoined(joining.sceneId), () => ws.close(1011, "Could not open the scene"));
  };

  /** an update; `bytes`: the size of its message (the room's queue is bounded in bytes too) */
  const update = async (room: Room, message: any, bytes: number) => {
    const batch = message.batch;
    const action = updateAction(batch);
    if (!allowed({ role: conn.person.role, signedIn: !!user }, action)) {
      conn.send({ t: "refused", batch: batch?.id ?? null, reason: refusalOf(conn.person.role, action).message, retry: false });
      return;
    }
    try {
      const agent = message.agent === true;
      await room.submit(batch, {
        by: user?.id ?? null,
        role: conn.person.role,
        email: conn.email,
        kind: agent ? "agent" : "user",
        origin: connId,
        ...(agent ? { agent: agentOf(conn.person) } : {}),
      }, bytes);
      // the sender learns of its batch through "applied" (or, sent twice, here)
      conn.send({ t: "ack", batch: batch?.id });
    } catch (error) {
      if (error instanceof RoomBusy) {
        // too much waits (./room/queueLimits.ts): nothing stored; the tab reconnects and sends it again after a backoff
        conn.send({ t: "refused", batch: batch?.id ?? null, reason: error.message, retry: true, busy: true });
        return;
      }
      const refused = error instanceof BatchRefused;
      conn.send({ t: "refused", batch: batch?.id ?? null, reason: refused ? error.reason : "The server could not store this change", retry: !refused });
      if (!refused) {
        console.error(`[live] ${room.sceneId}: ${logSafe((error as Error).message)}`);
      }
    }
  };

  /** a hello or an update that failed unexpectedly: the socket closes (the tab reconnects) */
  const failed = (error: unknown) => {
    console.error(`[live] ${logSafe(error instanceof Error ? error.message : error)}`);
    ws.close(1011, "Something went wrong");
  };

  // not async: a cursor or a preview (most messages) makes no promise
  ws.on("message", (data, isBinary) => {
    if (isBinary || !bucket.take()) {
      ws.close(4429, "Too many messages");
      return;
    }
    const text = data.toString();
    const message = parseMessage(text);
    if (message?.t === "hello") {
      hello(message).catch(failed);
      return;
    }
    // nothing before the tab is in the room (not even a pong: a socket without a hello is closed, HELLO_MS)
    if (!room?.conns.has(connId)) {
      return;
    }
    if (message?.t === "ping") {
      conn.send({ t: "pong" });
    } else if (message?.t === "update") {
      update(room, message, text.length).catch(failed);
    } else {
      const presence = presenceOf(message);
      if (presence) {
        room.presence(connId, presence.kind, presence.value);
      }
    }
  });
  const gone = () => {
    clearTimeout(helloTimer);
    room?.leave(connId);
  };
  ws.on("close", gone);
  ws.on("error", gone);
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

/** the visible part of a tab's canvas (scene coordinates and zoom), for those who follow it */
const cleanViewport = (message: any) => ({
  x: num(message.x),
  y: num(message.y),
  width: Math.max(0, num(message.width)),
  height: Math.max(0, num(message.height)),
  zoom: Math.min(30, Math.max(0.1, num(message.zoom) || 1)),
});

const parseMessage = (text: string): any => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** an update's kind for the access check: comments only ("msg.comment"), or elements and settings ("msg.update") */
export const updateAction = (batch: any): "msg.update" | "msg.comment" => {
  const elements = Array.isArray(batch?.elements) ? batch.elements.length : 0;
  const docKeys = batch?.doc && typeof batch.doc === "object" ? Object.keys(batch.doc) : [];
  return elements === 0 && docKeys.every((key) => key === "kurviqComments") ? "msg.comment" : "msg.update";
};

/** the seq a tab says it has (null: none, or not a valid one) */
const sinceOf = (seq: unknown) => (typeof seq === "number" && Number.isInteger(seq) && seq >= 0 ? seq : null);

/** the most unanswered batch ids a hello may name */
const MAX_PENDING = 200;

/** the batch ids a hello names as unanswered (valid ids only, at most MAX_PENDING) */
export const pendingOf = (pending: unknown): string[] =>
  Array.isArray(pending) ? pending.filter((id): id is string => typeof id === "string" && /^[\w.:-]{1,80}$/.test(id)).slice(0, MAX_PENDING) : [];

/** a presence message (cursor, selection, idle state, preview), cleaned; null: not one */
const presenceOf = (message: any): { kind: PresenceKind; value: unknown } | null => {
  switch (message?.t) {
    case "preview":
      return { kind: "preview", value: message.elements };
    case "pointer":
      return { kind: "pointer", value: cleanPointer(message) };
    case "selection":
      return { kind: "selection", value: Array.isArray(message.ids) ? message.ids.filter((id: unknown) => typeof id === "string").slice(0, 500) : [] };
    case "viewport":
      return { kind: "viewport", value: cleanViewport(message) };
    case "state":
      return { kind: "state", value: ["active", "idle", "away"].includes(message.s) ? message.s : "active" };
    default:
      return null;
  }
};

export { PROTOCOL } from "./room/room";
