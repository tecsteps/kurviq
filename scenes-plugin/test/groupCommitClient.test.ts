// Code review round 4 (U2, the app): a bound group too large for one message
// end to end, the tab's side (src/online/liveDoc.ts: collect → outgoing →
// updateMessages, the room's answers) against the real room and socket
// (online/server/src/live.ts, room/groups.ts, room/room.ts). The room
// commits the group as one or refuses all of it; refused, the tab keeps the
// whole group (never half of it in the room, never taken back off the
// canvas), also over a reload, and an unrelated edit still goes (A3#2, A3#9).
import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import { attachSocket } from "../../online/server/src/live";
import { QUEUE_LIMITS, WriteBudget } from "../../online/server/src/room/queueLimits";
import { Room } from "../../online/server/src/room/room";
import { LiveDoc, savedToRestore, updateMessages } from "../src/online/liveDoc";

import type { El, SceneState } from "../../online/server/src/room/core";
import type { RoomStore } from "../../online/server/src/room/room";
import type { LiveEl, SavedPending } from "../src/online/liveDoc";

const rect = (id: string, extra: Record<string, unknown> = {}): El => ({ id, type: "rectangle", x: 0, y: 0, width: 10, height: 10, version: 1, versionNonce: 1, ...extra });

/** a room's store in memory */
const memoryStore = (elements: El[]) => {
  const state: SceneState = { seq: 1, elements: new Map(elements.map((el) => [el.id, el])), doc: {} };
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
  return { store, state, commits };
};

/** a WebSocket as the ws package has it, enough for attachSocket */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: any[] = [];
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
  terminate() {
    this.close();
  }
  say(message: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
}

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const user = (id: string) => ({ id, email: `${id}@example.com`, name: id, avatar: null }) as any;

/**
 * A tab: its LiveDoc and canvas, joined to the room through the real socket
 * handler. `send` collects and sends what changed (as cloudLive.pump does),
 * `answers` takes the room's answers in (as cloudLive.onMessage does).
 */
let nonces = 1_000;
const newDoc = () => new LiveDoc({ batchId: () => `l-${crypto.randomUUID()}`, nonce: () => ++nonces });

/** a tab that opened the scene at seq 1 (its canvas: that version) */
const opened = (canvas: readonly LiveEl[]) => {
  const live = newDoc();
  live.start(1, canvas);
  return live;
};

const tabOf = async (room: Room, canvas: LiveEl[], live = opened(canvas)) => {
  const ws = new FakeSocket();
  attachSocket(() => room, ws as any, user("u-a"), "write", 1_000);
  ws.say({ t: "hello", v: 1, ...(live.seq === null ? {} : { seq: live.seq }), pending: live.pendingIds() });
  for (let wait = 0; wait < 100 && !ws.sent.some((message) => message.t === "init"); wait++) {
    await settle(10);
  }
  let read = 0;
  const lookup = () => {
    const byId = new Map(canvas.map((el) => [el.id, el]));
    return (id: string) => byId.get(id);
  };
  const show = (shown: readonly LiveEl[]) => {
    const at = new Map(canvas.map((el, index) => [el.id, index]));
    for (const el of shown) {
      const index = at.get(el.id);
      if (index === undefined) {
        canvas.push(el);
      } else {
        canvas[index] = el;
      }
    }
  };
  const refusals: string[] = [];
  const answers = () => {
    for (const message of ws.sent.slice(read)) {
      if (message.t === "init") {
        live.requeue(lookup());
        show(live.receive(message.seq, message.elements, undefined, lookup(), null, live.landed(message.landed ?? [], lookup())).elements);
      } else if (message.t === "applied") {
        show(live.receive(message.seq, message.elements, undefined, lookup(), message.batch).elements);
      } else if (message.t === "ack") {
        show(live.acked(message.batch, lookup()).elements);
      } else if (message.t === "refused") {
        refusals.push(message.reason);
        show(live.refused(message.batch, lookup(), message.reason).elements);
      }
    }
    read = ws.sent.length;
  };
  answers();
  const send = async () => {
    for (const batch of live.collect(canvas)) {
      for (const update of updateMessages(batch, live.outgoing(batch))) {
        ws.say(update);
      }
    }
    await settle(120);
    answers();
  };
  return { ws, live, canvas, send, answers, refusals, lookup };
};

/** a pasted frame with 5,000 children (the children first, as Excalidraw orders a pasted frame) */
const pastedFrame = () => [...Array.from({ length: 5_000 }, (_, i) => rect(`c${i}`, { frameId: "frame", x: i })), rect("frame", { type: "frame" })];

const orphans = (state: SceneState) => [...state.elements.values()].filter((el) => el.id.startsWith("c") && el.frameId !== "frame");

describe("a large paste as one group commit (collect → outgoing → room)", () => {
  it("refused whole at the scene's limit: nothing of it in the room, all of it kept on the canvas; an unrelated edit goes; kept over a reload; sent whole again once it changes", async () => {
    const existing = Array.from({ length: 18_500 }, (_, i) => rect(`e${i}`));
    const { store, state, commits } = memoryStore(existing);
    const room = new Room("s", store, Date.now, new WriteBudget({ ...QUEUE_LIMITS }));
    const canvas: LiveEl[] = existing.map((el) => ({ ...el }) as LiveEl);
    const tab = await tabOf(room, canvas);
    expect(tab.live.seq).toBe(1);
    canvas.push(...(pastedFrame() as LiveEl[]), rect("solo") as LiveEl);
    await tab.send();
    // the paste refused whole: no child without its frame, nothing of it stored
    expect(tab.refusals).toEqual([expect.stringContaining("20,000")]);
    expect(orphans(state)).toEqual([]);
    expect(state.elements.has("frame")).toBe(false);
    expect(state.elements.has("solo")).toBe(true); // the unrelated edit went on its own
    expect(commits).toHaveLength(1); // the unrelated edit's
    // kept here: on the canvas (not deleted), unsent, never sent again on its own
    expect(canvas.filter((el) => el.frameId === "frame" && !el.isDeleted)).toHaveLength(5_000);
    expect(tab.live.kept).toHaveLength(1);
    expect(tab.live.kept[0].ids).toHaveLength(5_001);
    expect(tab.live.collect(canvas)).toEqual([]);
    expect(tab.live.settled(canvas)).toBe(false);
    // an unrelated element moved: it goes, the kept group doesn't (A3#9)
    const solo = canvas.findIndex((el) => el.id === "solo");
    canvas[solo] = { ...canvas[solo], x: 50, version: canvas[solo].version + 1, versionNonce: 77 };
    await tab.send();
    expect(state.elements.get("solo")?.x).toBe(50);
    expect(state.elements.has("frame")).toBe(false);

    // a reload: what the tab kept (IndexedDB) comes back with the canvas (the browser's copy)
    const saved: SavedPending = structuredClone({ seq: tab.live.seq, at: Date.now(), batches: tab.live.inflight.slice(), kept: tab.live.kept });
    const restoredList = savedToRestore([["me", saved]], { tab: "me", base: String(tab.live.seq), alive: () => false, now: Date.now() });
    const live = newDoc();
    live.start(tab.live.seq, [...state.elements.values()] as LiveEl[]);
    live.restore(restoredList.batches, restoredList.kept);
    const reloaded = await tabOf(room, canvas, live);
    await reloaded.send();
    expect(commits).toHaveLength(2); // nothing of the paste went after the reload
    expect(orphans(state)).toEqual([]);
    expect(reloaded.live.kept).toHaveLength(1);

    // the user moves a child: the whole group goes again (all of it, under a new group id), refused whole again
    const child = canvas.findIndex((el) => el.id === "c7");
    canvas[child] = { ...canvas[child], x: 700, version: canvas[child].version + 1, versionNonce: 88 };
    const before = reloaded.ws.sent.length;
    const resent = reloaded.live.collect(canvas);
    expect(resent.map((batch) => [batch.group ?? false, batch.elements.length])).toEqual([[true, 5_001]]);
    for (const update of updateMessages(resent[0], reloaded.live.outgoing(resent[0]))) {
      reloaded.ws.say(update);
    }
    await settle(120);
    reloaded.answers();
    expect(reloaded.ws.sent.slice(before).filter((message) => message.t === "refused")).toEqual([{ t: "refused", batch: resent[0].id, reason: expect.stringContaining("20,000"), retry: false }]);
    expect(commits).toHaveLength(2);
    expect(orphans(state)).toEqual([]);
    expect(reloaded.live.kept).toHaveLength(1);
  });

  it("with room for it: the room commits the whole group as one batch (under the group's id), every child with its frame, and the tab is settled", async () => {
    const existing = Array.from({ length: 14_000 }, (_, i) => rect(`e${i}`));
    const { store, state, commits } = memoryStore(existing);
    const room = new Room("s", store, Date.now, new WriteBudget({ ...QUEUE_LIMITS }));
    const canvas: LiveEl[] = existing.map((el) => ({ ...el }) as LiveEl);
    const tab = await tabOf(room, canvas);
    canvas.push(...(pastedFrame() as LiveEl[]));
    const batches = tab.live.collect(canvas);
    expect(batches.map((batch) => [batch.group ?? false, batch.elements.length])).toEqual([[true, 5_001]]);
    const [group] = batches;
    for (const update of updateMessages(group, tab.live.outgoing(group))) {
      tab.ws.say(update);
    }
    await settle(150);
    tab.answers();
    expect(commits).toEqual([group.id]);
    expect([...state.elements.values()].filter((el) => el.frameId === "frame")).toHaveLength(5_000);
    expect(tab.live.inflight).toEqual([]);
    expect(tab.live.settled(canvas)).toBe(true);
  });
});
