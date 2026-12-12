// The rooms' bounded write queues (online/server/src/room/queueLimits.ts,
// room.ts write): a room takes a batch only while its own queue and all rooms'
// queues together are below their limits; above them the batch is refused as
// busy (nothing read or stored, retry), the socket says so (live.ts), the REST
// save answers 503, and a tab (liveDoc.ts, driven as cloudLive.ts drives it)
// sends the refused change again on a new connection: it lands exactly once,
// after the changes before it.
import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import { submitError } from "../../online/server/src/api";
import { attachSocket } from "../../online/server/src/live";
import { QUEUE_LIMITS, RoomBusy, WriteBudget } from "../../online/server/src/room/queueLimits";
import { Room } from "../../online/server/src/room/room";
import { LiveDoc } from "../src/online/liveDoc";

import type { Batch, El, SceneState } from "../../online/server/src/room/core";
import type { Conn, RoomStore, Submitter } from "../../online/server/src/room/room";
import type { LiveEl } from "../src/online/liveDoc";

const rect = (id: string, x = 0, version = 1): El => ({ id, type: "rectangle", x, y: 0, width: 10, height: 10, version, versionNonce: version, index: `a${id}`, strokeColor: "#000" });

/** a store in memory whose commits wait until `release` (the queue fills meanwhile) */
const heldStore = () => {
  const state: SceneState = { seq: 0, elements: new Map([["a", rect("a")]]), doc: {} };
  const batches = new Map<string, number>();
  const commits: Array<{ batchId: string; x: unknown }> = [];
  let gate: Promise<void> = Promise.resolve();
  let open: () => void = () => {};
  const store: RoomStore = {
    load: async () => ({ seq: state.seq, elements: new Map(state.elements), doc: state.doc }),
    commit: async ({ expected, accepted, batchId }) => {
      await gate;
      expect(expected).toBe(state.seq);
      state.seq += 1;
      for (const el of accepted.elements) {
        state.elements.set(el.id, el);
      }
      batches.set(batchId, state.seq);
      commits.push({ batchId, x: accepted.elements.find((el) => el.id === "a")?.x });
      return state.seq;
    },
    seqOfBatch: async (batchId) => batches.get(batchId) ?? null,
    landed: async (ids) => new Set(ids.filter((id) => batches.has(id))),
    changedSince: async () => null,
  };
  return {
    store,
    state,
    commits,
    hold: () => {
      gate = new Promise((resolve) => (open = resolve));
    },
    release: () => open(),
  };
};

const writer: Submitter = { by: "u-test", role: "write", email: null };
const move = (id: string, x: number, version: number): Batch => ({ id, elements: [{ el: rect("a", x, version + 1), base: version, fields: ["x"] }] });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("WriteBudget", () => {
  const limits = { roomBatches: 2, roomBytes: 100, totalBatches: 3, totalBytes: 150 };

  it("takes a batch while its room and the process are below the limits", () => {
    const budget = new WriteBudget(limits);
    expect(budget.refusal({ batches: 0, bytes: 0 }, 10)).toBeNull();
    expect(budget.refusal({ batches: 1, bytes: 10 }, 10)).toBeNull();
    expect(budget.refusal({ batches: 2, bytes: 20 }, 10)?.scope).toBe("room");
    expect(budget.refusal({ batches: 1, bytes: 95 }, 10)?.scope).toBe("room");
    expect(budget.refused).toBe(2); // counted for the health check
  });

  it("refuses above the process' limits, in batches and in bytes", () => {
    const budget = new WriteBudget(limits);
    budget.add(1, 10);
    budget.add(1, 10);
    budget.add(1, 10);
    expect(budget.refusal({ batches: 0, bytes: 0 }, 10)?.scope).toBe("server");
    budget.add(-1, 10);
    expect(budget.refusal({ batches: 0, bytes: 0 }, 10)).toBeNull();
    expect(budget.refusal({ batches: 0, bytes: 0 }, 140)?.scope).toBe("server");
    budget.add(-1, 10);
    budget.add(-1, 10);
    expect([budget.batches, budget.bytes]).toEqual([0, 0]);
  });

  it("takes one batch larger than every limit when nothing waits (it can't be refused for good)", () => {
    const budget = new WriteBudget(limits);
    expect(budget.refusal({ batches: 0, bytes: 0 }, 10_000)).toBeNull();
  });

  it("has room for the largest message a tab may send", () => {
    expect(QUEUE_LIMITS.roomBytes).toBeGreaterThanOrEqual(4 * 1024 * 1024);
    expect(QUEUE_LIMITS.totalBytes).toBeGreaterThanOrEqual(QUEUE_LIMITS.roomBytes);
  });
});

describe("a room at its queue's limit", () => {
  it("refuses a new batch as busy before reading or storing anything, and takes batches again once the queue drains", async () => {
    const held = heldStore();
    const budget = new WriteBudget({ ...QUEUE_LIMITS, roomBatches: 2 });
    const room = new Room("s", held.store, Date.now, budget);
    await room.current();
    held.hold();
    const first = room.submit(move("b1", 10, 1), writer, 100);
    const second = room.submit(move("b2", 20, 2), writer, 100);
    await expect(room.submit(move("b3", 30, 3), writer, 100)).rejects.toBeInstanceOf(RoomBusy);
    expect([budget.batches, budget.bytes]).toEqual([2, 200]);
    held.release();
    await Promise.all([first, second]);
    expect(held.commits.map((c) => c.batchId)).toEqual(["b1", "b2"]); // in order, the refused one not at all
    expect([budget.batches, budget.bytes]).toEqual([0, 0]);
    await room.submit(move("b3", 30, 3), writer, 100);
    expect(held.commits.map((c) => c.batchId)).toEqual(["b1", "b2", "b3"]);
  });

  it("counts a batch the room refuses for another reason, or whose commit fails, out again", async () => {
    const held = heldStore();
    const budget = new WriteBudget();
    const room = new Room("s", held.store, Date.now, budget);
    await expect(room.submit({ id: "", elements: [] }, writer, 10)).rejects.toThrow("A change needs an id");
    held.store.commit = async () => {
      throw new Error("db down");
    };
    await expect(room.submit(move("b1", 10, 1), writer, 10)).rejects.toThrow("db down");
    expect([budget.batches, budget.bytes]).toEqual([0, 0]);
  });

  it("refuses when all rooms together are at the process' limit, also in a room with nothing waiting", async () => {
    const one = heldStore();
    const two = heldStore();
    const budget = new WriteBudget({ ...QUEUE_LIMITS, totalBatches: 2 });
    const roomOne = new Room("one", one.store, Date.now, budget);
    const roomTwo = new Room("two", two.store, Date.now, budget);
    await Promise.all([roomOne.current(), roomTwo.current()]);
    one.hold();
    const queued = [roomOne.submit(move("b1", 10, 1), writer), roomOne.submit(move("b2", 20, 2), writer)];
    const busy = await roomTwo.submit(move("c1", 5, 1), writer).catch((error) => error);
    expect(busy).toBeInstanceOf(RoomBusy);
    expect(busy.scope).toBe("server");
    one.release();
    await Promise.all(queued);
    await roomTwo.submit(move("c1", 5, 1), writer);
    expect(two.commits.map((c) => c.batchId)).toEqual(["c1"]);
  });

  it("answers a whole-scene save over the limit with a 503 to try again", async () => {
    const held = heldStore();
    const room = new Room("s", held.store, Date.now, new WriteBudget({ ...QUEUE_LIMITS, roomBatches: 1 }));
    await room.current();
    held.hold();
    const first = room.submit(move("b1", 10, 1), writer);
    const error = await room.submitWhole({ elements: [rect("a", 50, 5)] }, "w1", undefined, writer, 1_000).catch((e) => e);
    expect(error).toBeInstanceOf(RoomBusy);
    const http = submitError(error) as any;
    expect([http.status, http.extra]).toEqual([503, { busy: true }]);
    held.release();
    await first;
  });
});

/** a WebSocket as the ws package has it */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: string[] = [];
  send(data: string | Uint8Array) {
    this.sent.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
  say(message: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
  messages() {
    return this.sent.map((data) => JSON.parse(data));
  }
}

describe("the socket of a busy room", () => {
  it("refuses an update over the limit with retry (busy), and counts the message's bytes", async () => {
    const held = heldStore();
    const budget = new WriteBudget({ ...QUEUE_LIMITS, roomBatches: 1 });
    const room = new Room("s", held.store, Date.now, budget);
    const ws = new FakeSocket();
    attachSocket(() => room, ws as any, { id: "u-a", email: "a@example.com", name: "Anna", avatar: null } as any, "write", 1_000);
    ws.say({ t: "hello", v: 1 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    held.hold();
    const first = { t: "update", batch: move("b1", 10, 1) };
    ws.say(first);
    ws.say({ t: "update", batch: move("b2", 20, 2) });
    await tick();
    expect(budget.bytes).toBe(JSON.stringify(first).length);
    expect(ws.messages().find((m) => m.t === "refused")).toEqual({ t: "refused", batch: "b2", reason: "This scene has too many changes waiting", retry: true, busy: true });
    held.release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(ws.messages().filter((m) => m.t === "applied").map((m) => m.batch)).toEqual(["b1"]);
    expect([budget.batches, budget.bytes]).toEqual([0, 0]);
  });
});

describe("a tab whose batch the busy room refused", () => {
  it("sends the change again on a new connection: it lands exactly once, after the batch before it", async () => {
    const held = heldStore();
    const room = new Room("s", held.store, Date.now, new WriteBudget({ ...QUEUE_LIMITS, roomBatches: 1 }));
    let nonces = 100;
    let ids = 0;
    const live = new LiveDoc({ batchId: () => `t-${ids++}`, nonce: () => nonces++ });
    const canvas = new Map<string, LiveEl>([["a", rect("a") as LiveEl]]);
    live.start(0, [rect("a") as LiveEl]);
    const look = (id: string) => canvas.get(id);
    const edit = (x: number) => {
      const el = canvas.get("a")!;
      canvas.set("a", { ...el, x, version: el.version + 1, versionNonce: nonces++ });
    };
    let down: any[] = [];
    let conn: Conn;
    const connect = () => {
      const id = `c${ids++}`;
      down = [];
      conn = {
        id,
        person: { id, userId: "u-a", name: "Anna", avatar: null, color: "#000", role: "write" },
        email: "anna@example.com",
        send: (message) => down.push(structuredClone(message)),
        close: () => {},
        isOpen: () => true,
      };
      return room.join(conn, live.seq, live.pendingIds());
    };
    /** a batch to the room, as live.ts does it: ack, or refused (retry when not stored) */
    const send = (batch: ReturnType<LiveDoc["collect"]>[number]) =>
      room.submit({ ...batch, elements: live.outgoing(batch) } as Batch, { ...writer, origin: conn.id }).then(
        () => conn.send({ t: "ack", batch: batch.id }),
        (error) => conn.send({ t: "refused", batch: batch.id, reason: String(error), retry: error instanceof RoomBusy }),
      );
    /** the room's messages, as cloudLive.ts takes them (false: a refusal with retry, the socket closes) */
    const receive = () => {
      for (const message of down.splice(0)) {
        if (message.t === "init") {
          const landed = live.landed(message.landed ?? [], look);
          live.requeue(look);
          for (const el of live.receive(message.seq, message.elements, undefined, look, null, landed).elements) {
            canvas.set(el.id, el);
          }
        } else if (message.t === "applied") {
          for (const el of live.receive(message.seq, message.elements, undefined, look, message.batch).elements) {
            canvas.set(el.id, el);
          }
        } else if (message.t === "ack") {
          for (const el of live.acked(message.batch, look).elements) {
            canvas.set(el.id, el);
          }
        } else if (message.t === "refused") {
          expect(message.retry).toBe(true);
          room.leave(conn.id);
          return false;
        }
      }
      return true;
    };

    await connect();
    receive();
    held.hold();
    edit(10);
    const [b1] = live.collect([...canvas.values()]);
    const landing = send(b1); // waits in the queue (its commit is held)
    edit(20);
    const [b2] = live.collect([...canvas.values()]);
    await send(b2); // the queue is full: refused, busy
    expect(receive()).toBe(false);

    // the reconnect after the backoff: the room has b1 (it waited in the queue), not b2
    held.release();
    await landing;
    await connect();
    expect(down[0].landed).toEqual([b1.id]);
    receive();
    const again = live.collect([...canvas.values()]);
    expect(again.map((batch) => batch.id)).not.toContain(b2.id);
    for (const batch of again) {
      await send(batch); // NOSONAR S9382: in order, one after another
    }
    receive();
    // a late copy of the refused batch (an old socket's frame) is refused for good: it can't undo the newer change
    await expect(room.submit({ ...b2, elements: b2.elements } as Batch, writer)).rejects.toThrow("sent again under a new id");

    expect(held.commits.map((c) => c.x)).toEqual([10, 20]);
    expect(held.commits.map((c) => c.batchId)).toEqual([b1.id, again[0].id]); // each change once, in order
    expect(held.state.elements.get("a")?.x).toBe(20);
    expect(canvas.get("a")?.x).toBe(20);
    expect(live.inflight).toHaveLength(0);
  });
});
