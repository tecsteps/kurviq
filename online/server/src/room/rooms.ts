// The open rooms of this process: one per scene that is being edited or was
// written to in the last minute. A room is made on first use and unloaded 60 s
// after it went quiet, so memory holds only the scenes in use.

import { accessOf } from "../access";
import { loadState, commitBatch, sceneById, seqOfBatch, opsSince } from "../store";
import { writeBudget } from "./queueLimits";
import { Room } from "./room";

import type { Sql } from "../db";
import type { RoomStore } from "./room";

export const UNLOAD_AFTER_MS = 60_000;

export const roomStoreOf = (sql: Sql, sceneId: string): RoomStore => ({
  load: () => loadState(sql, sceneId),
  commit: (args) => commitBatch(sql, { sceneId, ...args }),
  seqOfBatch: (batchId) => seqOfBatch(sql, sceneId, batchId),
  access: async (userId) => {
    const scene = await sceneById(sql, sceneId);
    if (!scene) {
      return { role: null, trashed: true }; // deleted
    }
    return { role: (await accessOf(sql, scene, userId)).role, trashed: !!scene.trashed_at };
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
