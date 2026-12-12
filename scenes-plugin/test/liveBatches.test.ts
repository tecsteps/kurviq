// Batches of a cloud scene's live session (src/online/liveDoc.ts) as the room
// takes them (online/server/src/room/core.ts), found in the second review
// round: messages measured in UTF-8 bytes with their doc, a bound group too
// large for one message as a batch of its own sent in parts (the room
// commits it as one: ./groupCommitClient.test.ts), an image's bound group
// held back as a whole, old kept lists.
import { describe, expect, it } from "vitest";

import { utf8Bytes } from "../../scenes-mcp/elementSize.mjs";
import { applyBatch } from "../../online/server/src/room/core";
import { LANDED_KNOWN_MS, LiveDoc, PREVIEW_BYTES, messageParts, previewElements, roomDoc, savedToRestore, updateMessages, wireChange } from "../src/online/liveDoc";

import type { El, SceneState } from "../../online/server/src/room/core";
import type { LiveBatch, LiveEl } from "../src/online/liveDoc";

/** the server's limit per WebSocket message (online/server/src/live.ts MAX_MESSAGE_BYTES) */
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

const el = (id: string, extra: Record<string, unknown> = {}): LiveEl => ({ id, type: "rectangle", version: 1, versionNonce: 1, x: 0, y: 0, ...extra }) as LiveEl;

const newDoc = (now = () => 0) => {
  let batch = 0;
  let nonce = 1_000;
  return new LiveDoc({ batchId: () => `b${++batch}`, nonce: () => ++nonce, now });
};

/** what the session shows: onto the canvas (by id) */
const put = (canvas: LiveEl[], shown: readonly LiveEl[]) => {
  const at = new Map(canvas.map((value, index) => [value.id, index]));
  for (const value of shown) {
    const index = at.get(value.id);
    if (index === undefined) {
      canvas.push(value);
    } else {
      canvas[index] = value;
    }
  }
};

const lookup = (canvas: readonly LiveEl[]) => {
  const byId = new Map(canvas.map((value) => [value.id, value]));
  return (id: string) => byId.get(id);
};

/** a pasted frame with 5,000 children (the children first, as Excalidraw orders them) */
const pastedFrame = () => [...Array.from({ length: 5_000 }, (_, i) => el(`c${i}`, { frameId: "frame", x: i })), el("frame", { type: "frame" })];

/** the update messages as the session sends them (cloudLive.pump), as JSON */
const messages = (live: LiveDoc, batch: LiveBatch) => updateMessages(batch, live.outgoing(batch)).map((update) => JSON.stringify(update));

/** the room takes the batches in order (each one's elements as the tab sends them; a group's parts together, as the room commits them) */
const sendAll = (live: LiveDoc, batches: readonly LiveBatch[], state: SceneState) => {
  let n = 0;
  for (const batch of batches) {
    applyBatch(state, { id: batch.id, elements: live.outgoing(batch).map(wireChange) as never, ...(batch.doc ? { doc: roomDoc(batch.doc) } : {}) }, { now: 1, stamp: () => ++n });
  }
};

const emptyRoom = (): SceneState => ({ seq: 0, elements: new Map<string, El>(), doc: {} });

describe("batches as the room takes them", () => {
  it("5,000 children and their frame: one batch of its own (a group), sent in parts each within the room's limits; the room's one commit keeps every child's frame", () => {
    const live = newDoc();
    live.start(0, []);
    // the children come first on the canvas, their frame last (as Excalidraw orders a pasted frame)
    const batches = live.collect([el("other"), ...pastedFrame(), el("later")]);
    const group = batches.find((batch) => batch.group)!;
    expect(group.elements).toHaveLength(5_001);
    // unrelated edits never share the group's batch (A3#9)
    expect(batches.filter((batch) => !batch.group).flatMap((batch) => batch.elements.map((change) => change.el.id))).toEqual(["other", "later"]);
    const updates = updateMessages(group, live.outgoing(group));
    expect(updates).toHaveLength(2);
    expect(updates.map((update) => (update as { part?: unknown }).part)).toEqual([
      { group: group.id, n: 1, of: 2 },
      { group: group.id, n: 2, of: 2 },
    ]);
    for (const update of updates) {
      expect(update.batch.elements.length).toBeLessThanOrEqual(5_000);
      expect(update.batch.id).not.toBe(group.id); // part ids: transport only
    }
    const room = emptyRoom();
    sendAll(live, batches, room);
    expect(room.elements.size).toBe(5_003);
    const lost = [...room.elements.values()].filter((stored) => stored.id.startsWith("c") && stored.frameId !== "frame");
    expect(lost).toEqual([]);
  });

  it("measures messages in UTF-8 bytes: a frame with three texts of 300,000 CJK characters each stays within the server's limit per message", () => {
    const live = newDoc();
    live.start(0, []);
    const text = "漢".repeat(300_000);
    const canvas = [el("frame", { type: "frame" }), ...["t1", "t2", "t3"].map((id) => el(id, { type: "text", text, frameId: "frame" }))];
    const batches = live.collect(canvas);
    expect(batches.flatMap((batch) => batch.elements.map((change) => change.el.id)).sort((a, b) => a.localeCompare(b))).toEqual(["frame", "t1", "t2", "t3"]);
    for (const batch of batches) {
      for (const text of messages(live, batch)) {
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
      }
    }
    const room = emptyRoom();
    sendAll(live, batches, room);
    expect(["t1", "t2", "t3"].map((id) => room.elements.get(id)?.frameId)).toEqual(["frame", "frame", "frame"]);
  });

  it("counts the doc: four bound elements of 830,000 characters with a font doc of 1.1 MB go in two messages, each within the limit", () => {
    const live = newDoc();
    live.start(0, []);
    const big = "x".repeat(830_000);
    const canvas = [
      el("box", { boundElements: [{ id: "t1", type: "text" }, { id: "t2", type: "text" }, { id: "t3", type: "text" }], customData: { note: big } }),
      ...["t1", "t2", "t3"].map((id) => el(id, { type: "text", text: big, containerId: "box" })),
    ];
    const doc = { kurviqFonts: [{ id: "f1", dataURL: "y".repeat(1_100_000) }] };
    const batches = live.collect(canvas, doc);
    expect(batches).toHaveLength(2);
    expect(batches.some((batch) => batch.doc && batch.elements.length === 0)).toBe(true); // the doc in a message of its own
    for (const batch of batches) {
      for (const text of messages(live, batch)) {
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
      }
    }
  });

  it("a doc too large for one message is kept here (not sent), and said", () => {
    const live = newDoc();
    live.start(0, [el("a")]);
    const doc = { kurviqFonts: [{ id: "f1", dataURL: "字".repeat(1_500_000) }] };
    expect(live.collect([el("a")], doc)).toEqual([]);
    expect([...live.tooLargeDoc]).toEqual(["kurviqFonts"]);
    expect(live.settled([el("a")])).toBe(false);
  });

  it("a bound group too large for one message (five elements of 900 KB) goes as a group in parts, each within the limit; the room keeps every binding", () => {
    const live = newDoc();
    live.start(0, []);
    const big = "x".repeat(900_000);
    const ids = ["t1", "t2", "t3", "t4"];
    const canvas = [el("box", { boundElements: ids.map((id) => ({ id, type: "text" })), customData: { note: big } }), ...ids.map((id) => el(id, { type: "text", text: big, containerId: "box" })), el("other")];
    const batches = live.collect(canvas);
    const group = batches.find((batch) => batch.group)!;
    expect(group.elements.map((change) => change.el.id)).toEqual(["box", ...ids]);
    expect(messageParts(live.outgoing(group)).length).toBeGreaterThan(1);
    for (const text of messages(live, group)) {
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    }
    const room = emptyRoom();
    sendAll(live, batches, room);
    expect(room.elements.get("box")?.boundElements).toEqual(ids.map((id) => ({ id, type: "text" })));
    expect(ids.map((id) => room.elements.get(id)?.containerId)).toEqual(["box", "box", "box", "box"]);
  });
});

describe("an element too large for the room", () => {
  it("holds its whole bound group: a container never goes without its text (and loses it in the room)", () => {
    const live = newDoc();
    live.start(0, []);
    const box = el("box", { boundElements: [{ id: "label", type: "text" }] });
    const label = el("label", { type: "text", text: "x".repeat(1_100_000), containerId: "box" });
    const room = emptyRoom();
    sendAll(live, live.collect([box, label, el("other")]), room);
    expect([...room.elements.keys()]).toEqual(["other"]);
    expect([...live.tooLarge]).toEqual(["label"]);
    // the user shortens the text: both go together and keep their references
    const short = [box, { ...label, text: "short", version: 2, versionNonce: 2 }, el("other")];
    sendAll(live, live.collect(short), room);
    expect(room.elements.get("box")?.boundElements).toEqual([{ id: "label", type: "text" }]);
    expect(room.elements.get("label")?.containerId).toBe("box");
    expect(live.tooLarge.size).toBe(0);
  });
});

describe("previews", () => {
  it("stay within the byte limit: an element too large is left out (two large CJK texts held as a group never make a preview over the socket's limit)", () => {
    const big = [el("a", { type: "text", text: "漢".repeat(800_000) }), el("b", { type: "text", text: "漢".repeat(800_000) }), el("c")];
    const preview = previewElements(big);
    expect(preview.map((value) => value.id)).toEqual(["c"]);
    expect(Buffer.byteLength(JSON.stringify({ t: "preview", elements: previewElements(big.slice(0, 1).concat(el("d"))) }))).toBeLessThanOrEqual(PREVIEW_BYTES + 100);
    expect(previewElements(Array.from({ length: 300 }, (_, i) => el(`e${i}`)))).toHaveLength(200);
  });
});

describe("an image the server doesn't have", () => {
  const image = (extra: Record<string, unknown> = {}) => el("img", { type: "image", fileId: "f1", boundElements: [{ id: "arrow", type: "arrow" }], ...extra });
  const arrow = (extra: Record<string, unknown> = {}) => el("arrow", { type: "arrow", startBinding: { elementId: "img" }, ...extra });

  it("holds back its whole bound group, also a later batch's element bound to it; once the bytes are there, they go together and keep their binding", () => {
    const live = newDoc();
    live.start(0, []);
    const [first] = live.collect([image(), arrow()]);
    // the user moves the arrow while the image uploads: a later batch with the arrow only
    const [second] = live.collect([image(), arrow({ x: 50, version: 2, versionNonce: 2 })]);
    expect(second.elements.map((c) => c.el.id)).toEqual(["arrow"]);
    const missing = (value: LiveEl) => value.type === "image";
    expect(live.holdBackImages(first, missing)).toBe(false); // the image and the arrow bound to it wait
    expect(live.holdBackImages(second, () => false)).toBe(false); // the arrow refers to the waiting image: it waits too
    // the upload worked: collected again, both in one batch
    const canvas = [image(), arrow({ x: 50, version: 2, versionNonce: 2 })];
    const [third] = live.collect(canvas);
    expect(third.elements.map((c) => c.el.id).sort((a, b) => a.localeCompare(b))).toEqual(["arrow", "img"]);
    expect(live.holdBackImages(third, () => false)).toBe(true);
    const room = emptyRoom();
    sendAll(live, [third], room);
    expect(room.elements.get("arrow")?.startBinding).toEqual({ elementId: "img" });
    expect(room.elements.get("img")?.boundElements).toEqual([{ id: "arrow", type: "arrow" }]);
  });
});

describe("kept unanswered batches", () => {
  const DAY = 24 * 3_600_000;

  it("a list 8 days old on the start version is taken and asked about: the room has its batch, a collaborator's newer edit stays (no replay)", () => {
    const now = Date.UTC(2026, 11, 12);
    // the room at seq 1: a at x = 0
    const room: SceneState = { seq: 1, elements: new Map([["a", el("a") as El]]), doc: {} };
    let n = 0;
    const stamp = () => ++n;
    // the tab moves a to x = 10 (8 days ago); the room commits it, the answer is lost
    const before = newDoc(() => now - 8 * DAY);
    before.start(1, [el("a")]);
    const mine = { ...el("a"), x: 10, version: 2, versionNonce: 2 };
    const [sent] = before.collect([mine]);
    applyBatch(room, { id: sent.id, elements: before.outgoing(sent).map(wireChange) as never }, { now: 1, stamp });
    // a collaborator moves a to x = 20
    const theirs = room.elements.get("a")!;
    applyBatch(room, { id: "other", elements: [{ el: { ...theirs, x: 20, version: theirs.version + 1 }, base: theirs.version, fields: ["x"] }] as never }, { now: 2, stamp });
    room.seq = 3;
    // the tab reloads with its dirty canvas and its kept list (8 days old)
    const kept = { seq: 1, at: now - 8 * DAY, batches: [sent] };
    const { batches } = savedToRestore([["me", kept]], { tab: "me", base: "1", alive: () => false, now });
    expect(batches.map((batch) => batch.id)).toEqual([sent.id]);
    const live = newDoc(() => now);
    live.start(1, [el("a")]);
    live.restore(batches);
    // the hello names it, the room has it (it keeps batch ids for 60 days)
    const landed = live.landed([sent.id], lookup([mine]));
    expect(live.sentBefore(now - LANDED_KNOWN_MS)).toEqual([]);
    live.requeue(lookup([mine]));
    const shown = live.receive(room.seq, [...room.elements.values()] as LiveEl[], undefined, lookup([mine]), null, landed);
    const canvas = shown.elements.filter((value) => value.id === "a");
    expect(canvas[0].x).toBe(20);
    expect(live.collect(canvas)).toEqual([]);
  });

  it("a batch older than the room keeps batch ids is never sent again (its outcome can't be told: the session keeps the canvas as a copy)", () => {
    const now = Date.UTC(2026, 11, 12);
    const old = { seq: 3, at: now - 61 * DAY, batches: [{ id: "l-1", elements: [{ el: el("a", { x: 10 }), base: 1, fields: ["x"] }] }] };
    const { batches, drop } = savedToRestore([["me", old]], { tab: "me", base: "3", alive: () => false, now });
    expect(batches.map((batch) => batch.id)).toEqual(["l-1"]);
    expect(drop).toEqual(["me"]);
    const live = newDoc(() => now);
    live.start(3, [el("a")]);
    live.restore(batches);
    live.landed([], lookup([el("a", { x: 10 })])); // the room no longer knows
    expect(live.sentBefore(now - LANDED_KNOWN_MS).map((batch) => batch.id)).toEqual(["l-1"]);
  });
});

describe("utf8Bytes", () => {
  it("counts the bytes of the UTF-8 encoding exactly (a character outside the BMP is 4)", () => {
    for (const text of ["abc", "äöü", "漢字", "😀x", "", "a😀😀漢ä", JSON.stringify("\ud800")]) {
      expect(utf8Bytes(text)).toBe(Buffer.byteLength(text));
    }
  });

  it("an emoji-heavy bound pair of 1.6 MB goes together in one batch (not counted as 2.4 MB)", () => {
    const live = newDoc();
    live.start(0, []);
    const text = "😀".repeat(200_000); // 800 KB in UTF-8, 400,000 UTF-16 units
    const canvas = [el("box", { boundElements: [{ id: "label", type: "text" }], customData: { note: text } }), el("label", { type: "text", text, containerId: "box" })];
    const batches = live.collect(canvas);
    expect(live.tooLarge.size).toBe(0);
    expect(batches.map((batch) => [batch.group ?? false, batch.elements.map((change) => change.el.id)])).toEqual([[false, ["box", "label"]]]);
  });
});
