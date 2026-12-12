// Code review round 4 (U1, the server): a group commit through the real room
// (online/server/src/room/groups.ts, live.ts): parts staged per connection,
// the group applied or refused whole; the hello's landed lookup for 2,000
// ids; a commenter's whole save says when its drawing was not taken
// (`drawingIgnored`); scene and element sizes in UTF-8 bytes, the element
// rule shared with the app (scenes-mcp/elementSize.mjs); a Drive entry with
// an empty id infers no deletions.
import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import { changeBytes, ELEMENT_BYTES, elementTooLarge, utf8Bytes } from "../../scenes-mcp/elementSize.mjs";
import { splitDriveEntries } from "../../online/server/src/importRules";
import { BACKPRESSURE, MAX_PENDING, attachSocket, pendingOf } from "../../online/server/src/live";
import { applyBatch, BatchRefused, elementBytes, LIMITS, sceneBytes } from "../../online/server/src/room/core";
import { GROUP } from "../../online/server/src/room/groups";
import { QUEUE_LIMITS, WriteBudget } from "../../online/server/src/room/queueLimits";
import { Room } from "../../online/server/src/room/room";

import type { El, SceneState } from "../../online/server/src/room/core";
import type { RoomStore } from "../../online/server/src/room/room";

const rect = (id: string, extra: Record<string, unknown> = {}): El => ({ id, type: "rectangle", x: 0, y: 0, width: 10, height: 10, version: 1, versionNonce: 1, ...extra });

/** a room's store in memory: what it committed, by batch id */
const memoryStore = (elements: El[] = []) => {
  const state: SceneState = { seq: 0, elements: new Map(elements.map((el) => [el.id, el])), doc: {} };
  const batches = new Map<string, number>();
  const commits: string[] = [];
  const store: RoomStore = {
    load: async () => ({ seq: state.seq, elements: new Map(state.elements), doc: { ...state.doc } }),
    commit: async ({ accepted, batchId, doc }) => {
      state.seq += 1;
      for (const el of accepted.elements) {
        state.elements.set(el.id, el);
      }
      state.doc = doc;
      batches.set(batchId, state.seq);
      commits.push(batchId);
      return state.seq;
    },
    seqOfBatch: async (batchId) => batches.get(batchId) ?? null,
    landed: async (ids) => new Set(ids.filter((id) => batches.has(id))),
    changedSince: async () => null,
  };
  return { store, state, commits, batches };
};

/** a WebSocket as the ws package has it, enough for attachSocket */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: any[] = [];
  readonly closed: number[] = [];
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close(code: number) {
    this.closed.push(code);
    this.readyState = 3;
    this.emit("close");
  }
  terminate() {
    this.close(1006);
  }
  say(message: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
  of(t: string) {
    return this.sent.filter((message) => message.t === t);
  }
}

const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const user = (id: string) => ({ id, email: `${id}@example.com`, name: id, avatar: null }) as any;

/** a tab in the room (joined) */
const tab = async (room: Room, id = "u-a", role: "write" | "read" | "comment" = "write", groupIdleMs?: number) => {
  const ws = new FakeSocket();
  attachSocket(() => room, ws as any, user(id), role, 1_000, { groupIdleMs });
  ws.say({ t: "hello", v: 1 });
  await settle();
  expect(ws.of("init")).toHaveLength(1);
  return ws;
};

/** a pasted frame with `children` in it, as changes (new elements) */
const paste = (children: number) => [
  { el: rect("frame", { type: "frame" }) },
  ...Array.from({ length: children }, (_, i) => ({ el: rect(`c${i}`, { frameId: "frame" }) })),
];

/** the changes as parts of group `group`: `sizes` changes each */
const parts = (group: string, changes: unknown[], sizes: number[]) => {
  let at = 0;
  return sizes.map((size, i) => {
    const message = { t: "update", batch: { id: `${group}-p${i + 1}`, elements: changes.slice(at, at + size) }, part: { group, n: i + 1, of: sizes.length } };
    at += size;
    return message;
  });
};

const budgetOf = () => new WriteBudget({ ...QUEUE_LIMITS });

describe("a group commit through the room", () => {
  it("stages the parts (staged, nothing stored or broadcast), then applies the group as ONE batch: the frame and all its children", async () => {
    const { store, state, commits } = memoryStore([rect("e0")]);
    const budget = budgetOf();
    const room = new Room("s", store, Date.now, budget);
    const mine = await tab(room, "u-a");
    const theirs = await tab(room, "u-b");
    const [p1, p2, p3] = parts("g1", paste(4_500), [2_000, 2_000, 501]);
    mine.say(p1);
    mine.say(p2);
    await settle();
    expect(mine.of("staged")).toEqual([{ t: "staged", batch: "g1-p1" }, { t: "staged", batch: "g1-p2" }]);
    expect(commits).toEqual([]);
    expect(theirs.of("applied")).toEqual([]);
    expect(budget.bytes).toBeGreaterThan(0); // the staged parts count against the queue
    mine.say(p3);
    await settle(50);
    expect(commits).toEqual(["g1"]);
    expect(state.elements.size).toBe(4_502);
    expect(state.elements.get("c4499")?.frameId).toBe("frame"); // never repaired away: the frame came with them
    const [applied] = theirs.of("applied");
    expect(applied.batch).toBe("g1");
    expect(applied.elements).toHaveLength(4_501);
    expect(mine.of("ack")).toEqual([{ t: "ack", batch: "g1" }]);
    expect(mine.of("refused")).toEqual([]);
    expect([budget.batches, budget.bytes]).toEqual([0, 0]);
  });

  it("with 18,500 elements in the room, a 5,001-element paste (frame + children) is refused whole: nothing lands, no orphaned child", async () => {
    const existing = Array.from({ length: 18_500 }, (_, i) => rect(`e${i}`));
    const { store, state, commits } = memoryStore(existing);
    const budget = budgetOf();
    const room = new Room("s", store, Date.now, budget);
    const mine = await tab(room);
    const theirs = await tab(room, "u-b");
    for (const message of parts("g2", paste(5_000), [2_000, 2_000, 1_001])) {
      mine.say(message);
    }
    await settle(80);
    expect(mine.of("staged").map((m) => m.batch)).toEqual(["g2-p1", "g2-p2"]);
    expect(mine.of("refused")).toEqual([{ t: "refused", batch: "g2", reason: expect.stringContaining("limit of 20,000 elements"), retry: false }]);
    expect(commits).toEqual([]);
    expect(state.elements.size).toBe(18_500);
    expect([...state.elements.values()].some((el) => el.frameId === "frame")).toBe(false);
    expect(theirs.of("applied")).toEqual([]);
    expect([budget.batches, budget.bytes]).toEqual([0, 0]);
    // the same paste fits once there is room: all of it lands in one batch
    const { store: roomy, state: roomyState } = memoryStore(existing.slice(0, 14_000));
    const room2 = new Room("s2", roomy, Date.now, budget);
    const again = await tab(room2);
    for (const message of parts("g3", paste(5_000), [2_000, 2_000, 1_001])) {
      again.say(message);
    }
    await settle(80);
    expect(again.of("ack")).toEqual([{ t: "ack", batch: "g3" }]);
    expect(roomyState.elements.size).toBe(19_001);
    expect([...roomyState.elements.values()].filter((el) => el.frameId === "frame")).toHaveLength(5_000);
  });

  it("drops a group without its next part within the time (refused, retry) and releases its bytes; a late part is out of order", async () => {
    const { store, commits } = memoryStore();
    const budget = budgetOf();
    const room = new Room("s", store, Date.now, budget);
    const mine = await tab(room, "u-a", "write", 30);
    const [p1, p2] = parts("g4", paste(3), [2, 2]);
    mine.say(p1);
    await settle();
    expect(budget.bytes).toBeGreaterThan(0);
    await settle(60);
    expect(mine.of("refused")).toEqual([{ t: "refused", batch: "g4", reason: "The next part of this group of changes didn't come in time", retry: true }]);
    expect(budget.bytes).toBe(0);
    mine.say(p2);
    await settle();
    expect(mine.of("refused").at(-1)).toMatchObject({ batch: "g4", retry: true, reason: expect.stringContaining("out of order") });
    expect(commits).toEqual([]);
    expect(GROUP.idleMs).toBe(60_000);
  });

  it("a part out of order or sent twice drops the group (retry); a part of another group drops the staged one", async () => {
    const { store, commits } = memoryStore();
    const budget = budgetOf();
    const room = new Room("s", store, Date.now, budget);
    const mine = await tab(room);
    const [p1, p2, p3] = parts("g5", paste(5), [2, 2, 2]);
    mine.say(p1);
    mine.say(p1); // twice
    await settle();
    expect(mine.of("refused")).toEqual([{ t: "refused", batch: "g5", reason: expect.stringContaining("out of order or twice"), retry: true }]);
    expect(budget.bytes).toBe(0);
    mine.say(p1);
    mine.say(p3); // skipped p2
    await settle();
    expect(mine.of("refused")).toHaveLength(2);
    mine.say(p1);
    const [other] = parts("g6", [{ el: rect("x") }], [1, 1]);
    mine.say(other);
    await settle();
    expect(mine.of("refused").at(-1)).toMatchObject({ batch: "g5", retry: true, reason: expect.stringContaining("Another group") });
    expect(mine.of("staged").at(-1)).toEqual({ t: "staged", batch: "g6-p1" });
    expect(commits).toEqual([]);
    expect(p2.part.n).toBe(2);
  });

  it("a reconnect mid-group: the old socket's staged parts are dropped, the hello says the group never landed, the group sent again lands once", async () => {
    const { store, state, commits } = memoryStore();
    const budget = budgetOf();
    const room = new Room("s", store, Date.now, budget);
    const first = await tab(room);
    const [p1] = parts("g7", paste(3), [2, 2]);
    first.say(p1);
    await settle();
    first.close(1006);
    expect(budget.bytes).toBe(0);
    const second = new FakeSocket();
    attachSocket(() => room, second as any, user("u-a"), "write", 1_000);
    second.say({ t: "hello", v: 1, pending: ["g7"] });
    await settle();
    expect(second.of("init")[0].landed).toEqual([]);
    // g7 is abandoned: sent again under a new group id
    for (const message of parts("g8", paste(3), [2, 2])) {
      second.say(message);
    }
    await settle(30);
    expect(commits).toEqual(["g8"]);
    expect(state.elements.size).toBe(4);
    // the old id (a late copy) is refused, a resend of the landed group answers as known
    for (const message of parts("g7", paste(3), [2, 2])) {
      second.say(message);
    }
    for (const message of parts("g8", paste(3), [2, 2])) {
      second.say(message);
    }
    await settle(30);
    expect(second.of("refused").at(-1)).toMatchObject({ batch: "g7", retry: false });
    expect(second.of("ack").map((m) => m.batch)).toEqual(["g8", "g8"]);
    expect(commits).toEqual(["g8"]);
  });

  it("a part the role may not send refuses the whole group (no retry); a malformed part is refused", async () => {
    const { store, commits } = memoryStore();
    const room = new Room("s", store);
    const reader = await tab(room, "u-r", "read");
    const [p1] = parts("g9", paste(1), [1, 1]);
    reader.say(p1);
    reader.say({ t: "update", batch: { id: "b-x", elements: [] }, part: { group: "g10", n: 3, of: 2 } });
    await settle();
    expect(reader.of("refused")).toEqual([
      { t: "refused", batch: "g9", reason: expect.any(String), retry: false },
      { t: "refused", batch: "b-x", reason: "Not a valid part of a group of changes", retry: false },
    ]);
    expect(commits).toEqual([]);
  });

  it("staged bytes count against the room's queue: a full queue refuses the group as busy (retry) and frees its bytes", async () => {
    const { store } = memoryStore();
    const budget = new WriteBudget({ ...QUEUE_LIMITS, roomBytes: 600 });
    const room = new Room("s", store, Date.now, budget);
    const a = await tab(room, "u-a");
    const b = await tab(room, "u-b");
    const [a1] = parts("ga", paste(5), [6, 0]);
    a.say(a1); // alone in the queue: taken however large
    await settle();
    expect(a.of("staged")).toHaveLength(1);
    const held = budget.bytes;
    expect(held).toBeGreaterThan(600);
    const [b1] = parts("gb", paste(1), [2, 0]);
    b.say(b1); // the room's queue is over its bytes
    await settle();
    expect(b.of("refused")).toEqual([{ t: "refused", batch: "gb", reason: "This scene has too many changes waiting", retry: true, busy: true }]);
    expect(budget.bytes).toBe(held);
  });

  it("an element group larger than a scene can hold is refused before it is all staged", async () => {
    const { store } = memoryStore();
    const room = new Room("s", store);
    const mine = await tab(room);
    const changes = Array.from({ length: 5_000 }, (_, i) => ({ el: rect(`n${i}`) }));
    const group = Array.from({ length: 5 }, (_, i) => ({ t: "update", batch: { id: `big-p${i + 1}`, elements: changes.map((c) => ({ el: { ...c.el, id: `${c.el.id}-${i}` } })) }, part: { group: "big", n: i + 1, of: 5 } }));
    for (const message of group) {
      mine.say(message);
    }
    await settle(100);
    expect(mine.of("staged")).toHaveLength(4);
    expect(mine.of("refused")).toEqual([{ t: "refused", batch: "big", reason: expect.stringContaining("at most 20,000"), retry: false }]);
  });
});

describe("the hello's landed lookup", () => {
  it("takes up to 2,000 pending ids and answers for all of them", async () => {
    const { store, batches } = memoryStore();
    const ids = Array.from({ length: 2_100 }, (_, i) => `p${i}`);
    expect(MAX_PENDING).toBe(2_000);
    expect(pendingOf(ids)).toHaveLength(2_000);
    batches.set("p5", 1);
    batches.set("p1999", 2);
    batches.set("p2050", 3); // beyond the 2,000: not asked
    const room = new Room("s", store);
    const ws = new FakeSocket();
    attachSocket(() => room, ws as any, user("u-a"), "write", 1_000);
    ws.say({ t: "hello", v: 1, pending: ids });
    await settle();
    expect(ws.of("init")[0].landed).toEqual(["p5", "p1999"]);
  });
});

describe("a commenter's whole save: drawingIgnored", () => {
  const commenter = { by: "u-c", role: "comment" as const, email: "c@example.com" };
  const scene = (extra: Record<string, unknown> = {}) => ({ elements: [rect("a")], appState: { viewBackgroundColor: "#fff" }, kurviqComments: [], ...extra });

  it("says so when the drawing, the settings or the fonts differ, also for a known batch id; not when only comments came", async () => {
    const { store, state } = memoryStore([rect("a")]);
    state.doc = { appState: { viewBackgroundColor: "#fff" } };
    const room = new Room("s", store);
    const same = await room.submitWhole(scene(), "w1", undefined, commenter);
    expect(same.drawingIgnored).toBe(false);
    const moved = await room.submitWhole(scene({ elements: [rect("a", { x: 50 })] }), "w2", undefined, commenter);
    expect(moved.drawingIgnored).toBe(true);
    expect(state.elements.get("a")?.x).toBe(0);
    expect((await room.submitWhole(scene({ appState: { viewBackgroundColor: "#000" } }), "w3", undefined, commenter)).drawingIgnored).toBe(true);
    expect((await room.submitWhole(scene({ kurviqFonts: [{ id: "f1", family: "Inter" }] }), "w4", undefined, commenter)).drawingIgnored).toBe(true);
    expect((await room.submitWhole(scene({ elements: [] }), "w5", undefined, commenter)).drawingIgnored).toBe(true); // it would delete "a"
    // a known batch id: no proof the drawing was taken
    const writer = { by: "u-w", role: "write" as const, email: "w@example.com" };
    await room.submitWhole(scene({ elements: [rect("a", { x: 9 })] }), "w6", undefined, writer);
    const again = await room.submitWhole(scene({ elements: [rect("a", { x: 50 })] }), "w6", undefined, commenter);
    expect(again).toMatchObject({ duplicate: true, drawingIgnored: true });
    const writerAgain = await room.submitWhole(scene({ elements: [rect("a", { x: 9 })] }), "w6", undefined, writer);
    expect(writerAgain.drawingIgnored).toBeUndefined();
  });
});

describe("sizes in UTF-8 bytes (A3#10, A3#12)", () => {
  it("counts a scene's elements as UTF-8: a scene of CJK text can't grow past what its init may send", () => {
    const cjk = (n: number) => "漢".repeat(n);
    const text = (id: string, n: number): El => ({ ...rect(id), type: "text", text: cjk(n) });
    expect(elementBytes(text("t", 10))).toBe(Buffer.byteLength(JSON.stringify(text("t", 10))));
    const state: SceneState = { seq: 0, elements: new Map(), doc: {} };
    let n = 0;
    const stamp = () => ++n;
    // 330,000 CJK characters: under 1 MB as UTF-8 (990,000 bytes + the JSON around)
    for (let i = 0; i < 75; i++) {
      try {
        applyBatch(state, { id: `b${i}`, elements: [{ el: text(`t${i}`, 330_000) }] }, { now: 1, stamp });
      } catch (error) {
        expect(error).toBeInstanceOf(BatchRefused);
        expect((error as BatchRefused).reason).toContain("size limit");
        break;
      }
    }
    expect(sceneBytes(state.elements)).toBeLessThanOrEqual(LIMITS.sceneBytes);
    expect(state.elements.size).toBeLessThanOrEqual(25); // 25 MB of UTF-8, not 25 M UTF-16 units (75 of them, ~74 MB)
    const init = JSON.stringify({ t: "init", seq: 1, full: true, elements: [...state.elements.values()], doc: state.doc });
    expect(Buffer.byteLength(init)).toBeLessThan(BACKPRESSURE.maxBytes);
  });

  it("the element rule the app uses is the room's, at the boundary, with the bindings delta", () => {
    const base = { ...rect("big"), type: "text", text: "" };
    const room: SceneState = { seq: 0, elements: new Map(), doc: {} };
    const bound = { add: [{ id: "arrow", type: "arrow" }], remove: [] };
    // fill with 3-byte characters up to the limit exactly
    const overhead = changeBytes(base, bound);
    const fill = Math.floor((ELEMENT_BYTES - overhead) / 3);
    const exact = { ...base, text: "漢".repeat(fill) + "a".repeat(ELEMENT_BYTES - overhead - fill * 3) };
    expect(changeBytes(exact, bound)).toBe(ELEMENT_BYTES);
    expect(elementTooLarge(exact, bound)).toBe(false);
    expect(() => applyBatch(room, { id: "ok", elements: [{ el: exact, bound }] }, { now: 1, stamp: () => 2 })).not.toThrow();
    const over = { ...exact, id: "big2", text: `${exact.text}a` };
    expect(elementTooLarge(over, bound)).toBe(true);
    expect(() => applyBatch(room, { id: "no", elements: [{ el: over, bound }] }, { now: 1, stamp: () => 3 })).toThrow(/larger than 1 MB/);
    // without a delta, "null" (4 bytes) counts
    expect(changeBytes(base)).toBe(utf8Bytes(JSON.stringify(base)) + 4);
    expect(utf8Bytes("aé漢😀\ud800")).toBe(Buffer.byteLength("aé漢😀\ud800"));
  });
});

describe("a Drive entry with an empty id (A3 I-11)", () => {
  it("counts as unidentified: no element is taken as removed in Drive", () => {
    const split = splitDriveEntries([rect("a"), { id: "", type: "rectangle" }]);
    expect(split.unidentified).toBe(true);
    expect([...split.kept]).toEqual([]);
  });
});
