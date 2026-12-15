// A tab's WebSocket into a scene's room: the protocol (concept, "Protocol"),
// one token bucket per connection, and the role checked on connect and by the
// room for every change.
//
// tab → room   hello {v, seq?, pending?}   update {batch, agent?, part?}   preview {elements}
//              pointer {…}   selection {ids}   state {s, agent?}   viewport {…}   ping
// room → tab   init {…, landed}   applied   ack {batch}   staged {batch}   refused {batch, reason, retry, busy?}
//              presence {updates}   join {person}   leave {id}   access {role}   pong   reload
//
// `pending`: the tab's batches it has no answer to (a lost connection, a
// reload; up to MAX_PENDING); `landed`: those the room has (the rest never
// arrived).
//
// `part: {group, n, of}` on an update: one part of a group of changes too
// large for one update, committed as ONE batch (id = group) when its last
// part comes (./room/groups.ts); the parts before it are answered `staged`
// (their own batch ids), the group `applied` / `ack` / `refused` as a whole.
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
//
// `agent` on a state: an agent worked through this tab in the last minutes
// (a boolean, passed on to the others as `agent`): they mark this person
// "agent working here". `account` on a person (init, join): the domain of
// their email, only to those who may see members' emails (./room/room.ts
// seesAccounts).

import { randomUUID } from "node:crypto";

import { allowed, refusalOf } from "./access";
import { logSafe } from "./http";
import { colorOf, OLDEST_PROTOCOL, SIGNED_OUT_CLOSE, SignedOut } from "./room/room";
import { BatchRefused, LIMITS } from "./room/core";
import { GroupStage, partOf } from "./room/groups";
import { RoomBusy } from "./room/queueLimits";
import { sceneJoined } from "./stats";

import type { WebSocket } from "ws";

import type { Added, Dropped } from "./room/groups";
import type { Conn, Person, PresenceKind, Room, RoomAgent, Submitter } from "./room/room";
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
export const personOf = (connId: string, user: UserRow, role: Role): Person => ({
  id: connId,
  userId: user.id,
  name: user.name || user.email.split("@")[0],
  avatar: user.avatar ?? null,
  color: colorOf(user.id),
  role,
});

/**
 * Outgoing backpressure (a tab that can't keep up: a stalled or very slow
 * connection). Above SLOW_BYTES waiting to go out, cursors and previews are
 * dropped (the next tick brings newer ones). A socket whose waiting bytes
 * make no progress for STALLED_MS (nothing of them went out) is closed: the
 * tab reconnects and catches up from its seq. A big init on a slow link
 * drains, however slowly, so it is never taken for a stalled socket. Above
 * MAX_BYTES waiting (well above the largest init: a whole scene's elements
 * are at most 25 MB as UTF-8, ./room/core.ts LIMITS.sceneBytes, its doc
 * 2 MB) the socket is closed however it drains: a tab reading a few bytes a
 * minute can't make the server keep everything sent to it.
 */
export const BACKPRESSURE = { slowBytes: 1024 * 1024, stalledMs: 60_000, maxBytes: 64 * 1024 * 1024 };

/**
 * A socket's outgoing progress: `since` when its buffer last went down (or
 * was empty), `mark` the bytes waiting then, `added` the bytes sent since.
 */
export type Drain = { since: number; mark: number; added: number };

export const drainOf = (now: number): Drain => ({ since: now, mark: 0, added: 0 });

/**
 * Whether a message may go out on a socket with `buffered` bytes waiting:
 * "send", "drop" (a presence message while slow) or "close" (no progress for
 * STALLED_MS, or more than MAX_BYTES waiting). `drain` is updated in place;
 * `sent` notes a message's bytes.
 */
export const backpressure = (message: unknown, buffered: number, drain: Drain, now: number): "send" | "drop" | "close" => {
  if (buffered > BACKPRESSURE.maxBytes) {
    return "close";
  }
  if (buffered === 0 || buffered < drain.mark + drain.added) {
    // empty, or some of what waited went out: progress
    drain.since = now;
    drain.mark = buffered;
    drain.added = 0;
  } else if (now - drain.since > BACKPRESSURE.stalledMs) {
    return "close";
  }
  const presence = (message as { t?: unknown } | null)?.t === "presence";
  return presence && buffered > BACKPRESSURE.slowBytes ? "drop" : "send";
};

/** a message of `bytes` went out on the socket (it waits in the buffer until sent) */
export const sent = (drain: Drain, bytes: number) => {
  drain.added += bytes;
};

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
 * `signedInAt`: when the tab's sign-in was made (the edge identity's): the
 * room refuses its join and its changes once the account signed out
 * everywhere after it. `track`: registers the socket from its upgrade on
 * (../room/rooms.ts Rooms.track), so closing the account's sockets reaches it
 * before its hello too; returns the function that forgets it. `sid`: the
 * session it was opened with (SERVER_STATE on): the room reads it again as the
 * tab joins and before each change commits (signed out on that device: refused).
 * `groupIdleMs`: how long a staged group waits for its next part (tests).
 */
export type SocketOptions = { signedInAt?: number; sid?: string; track?: (conn: Conn) => () => void; groupIdleMs?: number };

/**
 * A socket into a scene's room. `roomOf` names the scene's room when the tab
 * says hello (the one open then: a room dropped or unloaded since the socket
 * opened is never joined); the room reads the tab's access again as it joins.
 */
export const attachSocket = (
  roomOf: () => Room,
  ws: WebSocket,
  user: UserRow,
  role: Role,
  helloMs = HELLO_MS,
  { signedInAt, sid, track, groupIdleMs }: SocketOptions = {},
) => {
  const connId = randomUUID();
  const drain = drainOf(Date.now());
  const conn: Conn = {
    id: connId,
    person: personOf(connId, user, role),
    email: user.email,
    signedInAt,
    ...(sid ? { sid } : {}),
    send: (message, frame) => {
      if (ws.readyState !== ws.OPEN) {
        return;
      }
      const verdict = backpressure(message, ws.bufferedAmount, drain, Date.now());
      if (verdict === "close") {
        ws.terminate(); // a close frame would wait behind the stalled data; the tab reconnects
      } else if (verdict === "send") {
        // a shared frame goes as it is (a text frame, never binary)
        const data = frame ?? JSON.stringify(message);
        ws.send(data, { binary: false });
        sent(drain, typeof data === "string" ? Buffer.byteLength(data) : data.byteLength);
      }
    },
    close: (code, reason) => ws.close(code, reason),
    isOpen: () => ws.readyState === ws.OPEN,
  };
  const untrack = track?.(conn);
  const bucket = new TokenBucket(BUCKET.rate, BUCKET.burst);
  let joined = false;
  let room: Room | null = null;
  /** the group of changes being staged (made with the room at the hello) */
  let groups: GroupStage | null = null;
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
    groups = new GroupStage(joining, (dropped) => refuseGroup(dropped), groupIdleMs);
    await joining.join(conn, sinceOf(message.seq), pendingOf(message.pending)).then(() => sceneJoined(joining.sceneId), () => ws.close(1011, "Could not open the scene"));
  };

  /** the change as the room stores it: the account's, an agent's when the tab says so */
  const submitter = (agent: boolean): Submitter => ({
    by: user.id,
    role: conn.person.role,
    email: conn.email,
    kind: agent ? "agent" : "user",
    origin: connId,
    signedInAt: conn.signedInAt,
    ...(conn.sid ? { sid: conn.sid } : {}),
    ...(agent ? { agent: agentOf(conn.person) } : {}),
  });

  /** why the tab's role or the size refuses an update before the room sees it (null: it goes on) */
  const updateRefusal = (batch: any): string | null => {
    const action = updateAction(batch);
    if (!allowed({ role: conn.person.role, signedIn: true }, action)) {
      return refusalOf(conn.person.role, action).message;
    }
    return tooManyElements(batch);
  };

  /** a batch (or a whole group, `held`: its staged bytes) into the room; the sender learns of it through "applied" (or, sent twice, "ack") */
  const commit = async (room: Room, batch: any, agent: boolean, bytes: number, held = 0) => {
    try {
      await room.submit(batch, submitter(agent), bytes, held);
      conn.send({ t: "ack", batch: batch?.id });
    } catch (error) {
      notStored(room, batch?.id ?? null, error);
    }
  };

  /** a group the room won't commit: the tab is told (it keeps it, and sends it again when `retry`) */
  const refuseGroup = ({ group, reason, retry, busy }: Dropped) => {
    conn.send({ t: "refused", batch: group, reason, retry, ...(busy ? { busy } : {}) });
  };

  /** an update; `bytes`: the size of its message (the room's queue is bounded in bytes too) */
  const update = async (room: Room, message: any, bytes: number) => {
    const batch = message.batch;
    const part = partOf(message.part);
    if (part === "invalid") {
      conn.send({ t: "refused", batch: batch?.id ?? null, reason: "Not a valid part of a group of changes", retry: false });
      return;
    }
    const refusal = updateRefusal(batch);
    if (refusal) {
      if (part) {
        groups?.drop(refusal, { group: part.group }); // the whole group is refused
      }
      conn.send({ t: "refused", batch: part ? part.group : (batch?.id ?? null), reason: refusal, retry: false });
      return;
    }
    if (!part) {
      await commit(room, batch, message.agent === true, bytes);
      return;
    }
    const result: Added = groups?.add(part, batch, bytes) ?? { dropped: [] };
    result.dropped.forEach(refuseGroup);
    if (result.staged) {
      conn.send({ t: "staged", batch: batch.id });
    } else if (result.complete) {
      await commit(room, result.complete.batch, message.agent === true, bytes, result.complete.held);
    }
  };

  /** an update the room didn't store: the tab is told why, and whether to send it again */
  const notStored = (room: Room, batchId: string | null, error: unknown) => {
    if (error instanceof SignedOut) {
      // the sign-in ended while it waited (sign out everywhere): nothing stored, the tab keeps it until it is signed in again
      conn.send({ t: "refused", batch: batchId, reason: error.message, retry: true });
      ws.close(SIGNED_OUT_CLOSE, "Signed out");
      return;
    }
    if (error instanceof RoomBusy) {
      // too much waits (./room/queueLimits.ts): nothing stored; the tab reconnects and sends it again after a backoff
      conn.send({ t: "refused", batch: batchId, reason: error.message, retry: true, busy: true });
      return;
    }
    const refused = error instanceof BatchRefused;
    conn.send({ t: "refused", batch: batchId, reason: refused ? error.reason : "The server could not store this change", retry: !refused });
    if (!refused) {
      console.error(`[live] ${room.sceneId}: ${logSafe((error as Error).message)}`);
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
      for (const presence of presenceOf(message)) {
        room.presence(connId, presence.kind, presence.value);
      }
    }
  });
  const gone = () => {
    clearTimeout(helloTimer);
    untrack?.();
    groups?.drop("The connection closed");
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

/** a live update with more elements than one may carry (a tab sends big changes in parts); whole saves and imports are bounded by the scene's limits */
export const tooManyElements = (batch: any): string | null => {
  const count = Array.isArray(batch?.elements) ? batch.elements.length : 0;
  return count > LIMITS.elementsPerBatch ? `Too many elements in one change (${count}, at most ${LIMITS.elementsPerBatch})` : null;
};

/** an update's kind for the access check: comments only ("msg.comment"), or elements and settings ("msg.update") */
export const updateAction = (batch: any): "msg.update" | "msg.comment" => {
  const elements = Array.isArray(batch?.elements) ? batch.elements.length : 0;
  const docKeys = batch?.doc && typeof batch.doc === "object" ? Object.keys(batch.doc) : [];
  return elements === 0 && docKeys.every((key) => key === "kurviqComments") ? "msg.comment" : "msg.update";
};

/** the seq a tab says it has (null: none, or not a valid one) */
const sinceOf = (seq: unknown) => (typeof seq === "number" && Number.isInteger(seq) && seq >= 0 ? seq : null);

/** the most unanswered batch ids a hello may name (the room answers for all of them) */
export const MAX_PENDING = 2_000;

/** the batch ids a hello names as unanswered (valid ids only, at most MAX_PENDING) */
export const pendingOf = (pending: unknown): string[] =>
  Array.isArray(pending) ? pending.filter((id): id is string => typeof id === "string" && /^[\w.:-]{1,80}$/.test(id)).slice(0, MAX_PENDING) : [];

/**
 * A presence message (cursor, selection, idle state, preview), cleaned: what
 * the room passes on (none: not one). A "state" may say whether an agent
 * worked through the tab lately (`agent`, a boolean, nothing else: passed on
 * as its own field, ./room/room.ts PresenceKind).
 */
export const presenceOf = (message: any): Array<{ kind: PresenceKind; value: unknown }> => {
  switch (message?.t) {
    case "preview":
      return [{ kind: "preview", value: message.elements }];
    case "pointer":
      return [{ kind: "pointer", value: cleanPointer(message) }];
    case "selection":
      return [{ kind: "selection", value: Array.isArray(message.ids) ? message.ids.filter((id: unknown) => typeof id === "string").slice(0, 500) : [] }];
    case "viewport":
      return [{ kind: "viewport", value: cleanViewport(message) }];
    case "state":
      return [
        { kind: "state", value: ["active", "idle", "away"].includes(message.s) ? message.s : "active" },
        ...(typeof message.agent === "boolean" ? [{ kind: "agent" as const, value: message.agent }] : []),
      ];
    default:
      return [];
  }
};

export { PROTOCOL } from "./room/room";
