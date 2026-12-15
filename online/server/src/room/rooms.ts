// The open rooms of this process: one per scene that is being edited or was
// written to in the last minute. A room is made on first use and unloaded 60 s
// after it went quiet, so memory holds only the scenes in use.

import { accessOf } from "../access";
import { loadState, commitBatch, sceneById, seqOfBatch, landedBatches, opsSince } from "../store";
import { endedSince } from "../sessions";
import { BatchRefused } from "./core";
import { writeBudget } from "./queueLimits";
import { Room } from "./room";

import type { Sql } from "../db";
import type { Conn, RoomStore } from "./room";

export const UNLOAD_AFTER_MS = 60_000;

export { SIGNED_OUT_CLOSE } from "./room";

/**
 * A value Postgres refused as data (class 22, e.g. a string jsonb can't
 * hold): the transaction rolled back, nothing was stored, and the same change
 * would fail again. Refused, not "answer lost".
 */
export const isDataError = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("22");
};

export const roomStoreOf = (sql: Sql, sceneId: string): RoomStore => ({
  load: () => loadState(sql, sceneId),
  commit: async (args) => {
    try {
      return await commitBatch(sql, { sceneId, ...args });
    } catch (error) {
      if (isDataError(error)) {
        throw new BatchRefused("This change holds something the database can't store");
      }
      throw error;
    }
  },
  seqOfBatch: (batchId) => seqOfBatch(sql, sceneId, batchId),
  landed: (batchIds) => landedBatches(sql, sceneId, batchIds),
  access: async (userId, signedInAt, sid) => {
    if ((signedInAt !== undefined || sid !== undefined) && (await endedSince(sql, userId, signedInAt, sid))) {
      return { role: null, trashed: false, signedOut: true };
    }
    const scene = await sceneById(sql, sceneId);
    if (!scene) {
      return { role: null, trashed: true }; // deleted
    }
    const { role, entry } = await accessOf(sql, scene, userId);
    return { role, entry, trashed: !!scene.trashed_at };
  },
  changedSince: async (since) => {
    const ops = await opsSince(sql, sceneId, since, 2_000);
    // too many, or the oldest needed were pruned: the tab gets everything
    if (ops.length >= 2_000 || !ops.length || ops[0].seq !== since + 1) {
      return null;
    }
    const ids = new Set<string>();
    for (const op of ops) {
      for (const id of Object.keys(op.changed?.elements ?? {})) {
        ids.add(id);
      }
    }
    return [...ids];
  },
});

export class Rooms {
  private readonly rooms = new Map<string, Room>();
  /** every scene socket from its upgrade on (before its hello too), so closeUser reaches it wherever it is; with the session it was opened with (sid) */
  private readonly sockets = new Map<Conn, string | undefined>();
  private readonly sweeper: ReturnType<typeof setInterval>;

  constructor(private readonly storeOf: (sceneId: string) => RoomStore) {
    this.sweeper = setInterval(() => this.sweep(), 15_000);
    this.sweeper.unref();
  }

  get(sceneId: string) {
    let room = this.rooms.get(sceneId);
    if (!room) {
      room = new Room(sceneId, this.storeOf(sceneId));
      this.rooms.set(sceneId, room);
    }
    return room;
  }

  /** a socket from its upgrade until it closes (../live.ts attachSocket), opened with session `sid`: forgotten by the function returned */
  track(conn: Conn, sid?: string) {
    this.sockets.set(conn, sid);
    return () => {
      this.sockets.delete(conn);
    };
  }

  /** an account's sockets closed (signed out everywhere, account deleted): in every room, and those not in one yet */
  closeUser(userId: string, code: number, reason: string) {
    for (const room of this.rooms.values()) {
      room.closeUser(userId, code, reason);
    }
    for (const conn of [...this.sockets.keys()]) { // NOSONAR S7747: a copy, the loop deletes from this map
      if (conn.person.userId === userId) {
        this.sockets.delete(conn);
        if (conn.isOpen()) {
          conn.close(code, reason); // (one in a room was closed there already)
        }
      }
    }
  }

  /** the sockets opened with one session closed (signed out on that device, the session ran out) */
  closeSession(sid: string, code: number, reason: string) {
    for (const [conn, of] of [...this.sockets]) { // NOSONAR S7747: a copy, the loop deletes from this map
      if (of === sid) {
        this.sockets.delete(conn);
        if (conn.isOpen()) {
          conn.close(code, reason); // the room lets it go as its socket closes
        }
      }
    }
  }

  /** the sessions the open sockets were opened with (the hourly sweep asks which of them ended) */
  sessionIds() {
    const sids = new Set<string>();
    for (const sid of this.sockets.values()) {
      if (sid) {
        sids.add(sid);
      }
    }
    return sids;
  }

  /** the room if it is open (no load) */
  peek(sceneId: string) {
    return this.rooms.get(sceneId) ?? null;
  }

  /** forget a room (deleted scene, or its state must be read again): its tabs are closed, nobody joins it any more */
  drop(sceneId: string, reason?: string) {
    const room = this.rooms.get(sceneId);
    if (room) {
      room.closeAll(4410, reason ?? "This scene is gone");
      this.rooms.delete(sceneId);
    }
  }

  private sweep() {
    const now = Date.now();
    for (const [id, room] of this.rooms) {
      if (room.idle && now - room.lastActive > UNLOAD_AFTER_MS) {
        this.rooms.delete(id);
      }
    }
  }

  stats() {
    let sockets = 0;
    for (const room of this.rooms.values()) {
      sockets += room.conns.size;
    }
    // writes waiting in the queues now, and those refused as busy since the start (./queueLimits.ts)
    return { rooms: this.rooms.size, sockets, waiting: writeBudget.batches, busyRefusals: writeBudget.refused };
  }

  /** shutdown: every socket closed with 1012 (service restart): tabs come back after a moment */
  closeAll() {
    clearInterval(this.sweeper);
    for (const room of this.rooms.values()) {
      room.closeAll(1012, "Kurviq is restarting");
    }
  }
}
