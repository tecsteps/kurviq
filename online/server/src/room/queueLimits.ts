// How many writes may wait in the rooms' queues. Every room commits one batch
// at a time (./room.ts serial); batches that arrive faster than that wait in
// memory. Without a bound, enough sockets within their own rate limit (live.ts
// BUCKET) grow the queues until the process runs out of memory and every
// socket on the server closes (load test, steady mode). So a room takes a new
// batch only while its own queue and all rooms' queues together are below
// these limits; above them the batch is refused as "busy": nothing is stored,
// and the tab sends it again after a backoff (live.ts: refused with retry,
// cloudLive.ts reconnects and its hello asks which batches the room has).

/** the bounds of the waiting writes: per room, and all rooms of the process together */
export type QueueLimits = {
  roomBatches: number;
  /** bytes of the batches' messages (as received); at least the largest message, live.ts MAX_MESSAGE_BYTES */
  roomBytes: number;
  totalBatches: number;
  totalBytes: number;
};

export const QUEUE_LIMITS: QueueLimits = {
  roomBatches: 64,
  roomBytes: 16 * 1024 * 1024,
  totalBatches: 2_000,
  totalBytes: 64 * 1024 * 1024,
};

/** a write refused because too much waits already: nothing was stored, send it again later */
export class RoomBusy extends Error {
  constructor(readonly scope: "room" | "server") {
    super(scope === "room" ? "This scene has too many changes waiting" : "Kurviq has too many changes waiting");
  }
}

/** a room's own waiting writes */
export type Waiting = { batches: number; bytes: number };

/**
 * The writes waiting in all rooms of the process. A write is taken while its
 * room and the process are below the limits. A room's own limits never refuse
 * the first write into its empty queue, and when nothing waits anywhere a
 * write is always taken, however large: a big batch can't be refused for good.
 * Staged parts of a group of changes (./groups.ts) count as waiting bytes.
 */
export class WriteBudget {
  batches = 0;
  bytes = 0;
  /** writes refused as busy since the start (health) */
  refused = 0;

  constructor(readonly limits: QueueLimits = QUEUE_LIMITS) {}

  /**
   * Why a write of `bytes` into a room with `room` waiting must wait for
   * later (null: it is taken). `own`: bytes of the same group of changes
   * staged already (./groups.ts), not counted against it: a group alone is
   * taken like one large write.
   */
  refusal(room: Waiting, bytes: number, own = 0): RoomBusy | null {
    const { limits } = this;
    const roomBytes = room.bytes - own;
    const totalBytes = this.bytes - own;
    let busy: RoomBusy | null = null;
    if ((room.batches || roomBytes > 0) && (room.batches >= limits.roomBatches || roomBytes + bytes > limits.roomBytes)) {
      busy = new RoomBusy("room");
    } else if ((this.batches || totalBytes > 0) && (this.batches >= limits.totalBatches || totalBytes + bytes > limits.totalBytes)) {
      busy = new RoomBusy("server");
    }
    this.refused += busy ? 1 : 0;
    return busy;
  }

  /** a write starts waiting (1) or is done (-1); 0: staged bytes of a group held (bytes > 0) or released (bytes < 0) */
  add(batches: 1 | 0 | -1, bytes: number) {
    this.batches += batches;
    this.bytes += batches === 0 ? bytes : batches * bytes;
  }
}

/** the process' budget, shared by all its rooms */
export const writeBudget = new WriteBudget();
