// The room's presence ticks and shared frames (online/server/src/room/room.ts,
// live.ts): cursors and previews are coalesced per sender per tick (only the
// latest goes on), every message is serialized once however many tabs get it,
// and commits ("applied") are neither held back nor lost by presence.
import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { attachSocket } from "../../online/server/src/live";
import { Room, TICK_MS, presenceFrame } from "../../online/server/src/room/room";

import type { Conn, Frame, RoomStore } from "../../online/server/src/room/room";
import type { El, SceneState } from "../../online/server/src/room/core";

const rect = (id: string, x = 0, version = 1): El => ({ id, type: "rectangle", x, y: 0, width: 10, height: 10, version, versionNonce: version, index: `a${id}`, strokeColor: "#000" });

const memoryStore = (): RoomStore => {
  const state: SceneState = { seq: 0, elements: new Map([["a", rect("a")]]), doc: {} };
  const batches = new Map<string, number>();
  return {
    load: async () => ({ seq: state.seq, elements: new Map(state.elements), doc: state.doc }),
    commit: async ({ batchId }) => {
      state.seq += 1;
      batches.set(batchId, state.seq);
      return state.seq;
    },
    seqOfBatch: async (batchId) => batches.get(batchId) ?? null,
    landed: async (ids) => new Set(ids.filter((id) => batches.has(id))),
    changedSince: async () => [],
  };
};

const text = (frame: Frame) => (typeof frame === "string" ? frame : Buffer.from(frame).toString("utf8"));

/** a tab that keeps what it was sent, and the frame each message came with */
const tab = (id: string) => {
  const sent: any[] = [];
  const frames: Array<Frame | undefined> = [];
  const c: Conn = {
    id,
    person: { id, userId: `u-${id}`, name: id, avatar: null, color: "#000", role: "write" },
    email: `${id}@example.com`,
    send: (message, frame) => {
      sent.push(message);
      frames.push(frame);
    },
    close: () => {},
    isOpen: () => true,
  };
  return { c, sent, frames, presence: () => sent.filter((m) => m.t === "presence") };
};

const roomOf = async (...ids: string[]) => {
  const room = new Room("s", memoryStore());
  const tabs = ids.map(tab);
  for (const t of tabs) {
    await room.join(t.c, null);
  }
  return { room, tabs };
};

describe("presence ticks", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends on only the latest cursor of each sender, one message per tab per tick", async () => {
    const { room, tabs } = await roomOf("one", "two", "three");
    const [one, two, three] = tabs;
    for (let x = 0; x < 10; x++) {
      room.presence("one", "pointer", { x, y: 0 });
    }
    room.presence("two", "pointer", { x: 50, y: 0 });
    room.presence("two", "pointer", { x: 51, y: 0 });
    vi.advanceTimersByTime(TICK_MS + 1);
    expect(three.presence()).toEqual([{ t: "presence", updates: [{ from: "one", pointer: { x: 9, y: 0 } }, { from: "two", pointer: { x: 51, y: 0 } }] }]);
    expect(one.presence()).toEqual([{ t: "presence", updates: [{ from: "two", pointer: { x: 51, y: 0 } }] }]);
    expect(two.presence()).toEqual([{ t: "presence", updates: [{ from: "one", pointer: { x: 9, y: 0 } }] }]);
    vi.advanceTimersByTime(TICK_MS * 4);
    expect(three.presence()).toHaveLength(1); // nothing new: nothing sent
  });

  it("merges previews by element (the latest of each), keeping the order the elements came in", async () => {
    const { room, tabs } = await roomOf("one", "two");
    room.presence("one", "preview", [rect("p", 1), rect("q", 1)]);
    room.presence("one", "preview", [rect("p", 2)]);
    room.presence("one", "preview", [rect("r", 3), rect("p", 3)]);
    vi.advanceTimersByTime(TICK_MS + 1);
    const [message] = tabs[1].presence();
    expect(message.updates[0].preview.map((el: El) => [el.id, el.x])).toEqual([
      ["p", 3],
      ["q", 1],
      ["r", 3],
    ]);
  });

  it("serializes each message once: the frame is the message's JSON, shared by the tabs that get the same", async () => {
    const { room, tabs } = await roomOf("one", "two", "three", "four");
    room.presence("one", "pointer", { x: 1, y: 2 });
    room.presence("two", "selection", ["a"]);
    vi.advanceTimersByTime(TICK_MS + 1);
    for (const t of tabs) {
      t.sent.forEach((message, i) => {
        const frame = t.frames[i];
        if (message.t === "presence" || message.t === "join") {
          expect(frame).toBeDefined();
          expect(JSON.parse(text(frame!))).toEqual(message);
        }
      });
    }
    const last = (t: ReturnType<typeof tab>) => t.frames[t.sent.lastIndexOf(t.presence().at(-1))];
    expect(last(tabs[2])).toBe(last(tabs[3])); // the same bytes, not a copy per tab
    expect(text(last(tabs[0])!)).toBe(presenceFrame([JSON.stringify({ from: "two", selection: ["a"] })]));
  });

  it("sends a commit's applied at once and in order, while presence waits for its tick", async () => {
    const { room, tabs } = await roomOf("one", "two", "three");
    const [, two, three] = tabs;
    room.presence("one", "pointer", { x: 1, y: 1 });
    room.presence("one", "preview", [rect("a", 5, 2)]);
    for (let i = 1; i <= 5; i++) {
      await room.submit({ id: `b${i}`, elements: [{ el: rect("a", i * 10, i + 1), base: i, fields: ["x"] }] }, { by: "u-one", role: "write", email: null, origin: "one" }); // NOSONAR S9382: commits one after another on purpose
      room.presence("one", "pointer", { x: i, y: i });
    }
    const applied = two.sent.filter((m) => m.t === "applied");
    expect(applied.map((m) => [m.batch, m.seq])).toEqual([
      ["b1", 1],
      ["b2", 2],
      ["b3", 3],
      ["b4", 4],
      ["b5", 5],
    ]);
    expect(two.presence()).toHaveLength(0); // the tick hasn't come yet: the commits didn't wait for it
    vi.advanceTimersByTime(TICK_MS + 1);
    expect(two.presence()).toHaveLength(1);
    expect(two.presence()[0].updates[0].pointer).toEqual({ x: 5, y: 5 });
    // every tab got every commit, with the same shared frame
    const frameOf = (t: ReturnType<typeof tab>, batch: string) => t.frames[t.sent.findIndex((m) => m.batch === batch)];
    expect(frameOf(two, "b3")).toBe(frameOf(three, "b3"));
    expect(JSON.parse(text(frameOf(two, "b3")!))).toEqual(applied[2]);
  });
});

/** a WebSocket as the ws package has it: what was sent, and how */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: Array<{ data: string | Uint8Array; binary: unknown }> = [];
  closedWith: number | null = null;
  send(data: string | Uint8Array, options?: { binary?: boolean }) {
    this.sent.push({ data, binary: options?.binary });
  }
  close(code = 1000) {
    this.closedWith ??= code;
    this.readyState = 3;
    this.emit("close");
  }
  say(message: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
  messages() {
    return this.sent.map(({ data }) => JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8")));
  }
}

describe("the socket: presence through the tick", () => {
  it("passes a burst of cursors on as one message with the latest, as text frames", async () => {
    const room = new Room("s", memoryStore());
    const anna = new FakeSocket();
    const ben = new FakeSocket();
    attachSocket(() => room, anna as any, { id: "u-a", email: "a@example.com", name: "Anna", avatar: null } as any, "write", 1_000);
    attachSocket(() => room, ben as any, { id: "u-b", email: "b@example.com", name: "Ben", avatar: null } as any, "write", 1_000);
    anna.say({ t: "hello", v: 1 });
    ben.say({ t: "hello", v: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (let x = 1; x <= 8; x++) {
      anna.say({ t: "pointer", x, y: 0, tool: "pointer", button: "up" });
    }
    await new Promise((resolve) => setTimeout(resolve, TICK_MS * 3));
    const presence = ben.messages().filter((m) => m.t === "presence");
    expect(presence).toHaveLength(1);
    expect(presence[0].updates[0].pointer).toEqual({ x: 8, y: 0, tool: "pointer", button: "up" });
    expect(ben.sent.every((s) => s.binary === false)).toBe(true);
    expect(anna.messages().some((m) => m.t === "presence")).toBe(false);
  });

  it("closes the socket when a hello fails unexpectedly (no unhandled rejection)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const ws = new FakeSocket();
      attachSocket(
        () => {
          throw new Error("no room");
        },
        ws as any,
        { id: "u-a", email: "a@example.com", name: "Anna", avatar: null } as any,
        "write",
        1_000,
      );
      ws.say({ t: "hello", v: 1 });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(ws.closedWith).toBe(1011);
      expect(error).toHaveBeenCalledWith("[live] no room");
    } finally {
      error.mockRestore();
    }
  });
});
