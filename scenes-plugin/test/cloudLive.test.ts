// Live collaboration on cloud scenes: the tab's side of the room
// (src/online/liveDoc.ts), its presence helpers (src/online/livePresence.ts),
// the status chip's words, and how the controller leaves a live scene to the
// room (scenesController.liveHooks). The many-tab convergence is
// ./cloudConvergence.test.ts.
import { describe, expect, it } from "vitest";

import { applyBatch } from "../../online/server/src/room/core";
import { applyBound, boundDelta } from "../../scenes-mcp/boundElements.mjs";
import { LiveDoc, applyHeld, fieldsBetween, flatDoc, heldDraws, foreignCopyFix, heldEdits, overlay, sceneWithHeld, roomDoc, sameDocField, savedToRestore, startLive } from "../src/online/liveDoc";
import { backoff, byIndex, liveChipText, collaboratorsOf, followView, gestureIds, liveUrl, missingFiles, viewportChange, viewportOf } from "../src/online/livePresence";

import { controllerHarness, el, flush, syncedScene } from "./controllerHarness";
import { runModule } from "./runModule";

import type { El, SceneState } from "../../online/server/src/room/core";
import type { LiveEl } from "../src/online/liveDoc";

const rect = (id: string, extra: Partial<LiveEl> = {}): LiveEl => ({ id, type: "rectangle", version: 1, versionNonce: 1, x: 0, y: 0, strokeColor: "#000", index: `a${id}`, ...extra });

let nonces = 1_000;
const newDoc = () => {
  let ids = 0;
  return new LiveDoc({ batchId: () => `b${ids++}`, nonce: () => nonces++ });
};
const lookup = (canvas: LiveEl[]) => (id: string) => canvas.find((el) => el.id === id);
const edit = (el: LiveEl, patch: Partial<LiveEl>): LiveEl => ({ ...el, ...patch, version: el.version + 1, versionNonce: nonces++ });

/** a valid thread start (sceneComments.mjs cleanComment) */
const comment = (id: string, at = 1) => ({ id, thread: id, by: { name: "Me", key: "0123456789abcdef" }, at, u: at, text: `note ${id}`, pin: { x: 0, y: 0 } });

describe("LiveDoc", () => {
  it("sends only what changed here, with the version it was based on and the properties it changed", () => {
    const doc = newDoc();
    const a = rect("a");
    doc.start(5, [a, rect("b")]);
    const moved = edit(a, { x: 40 });
    const [batch] = doc.collect([moved, rect("b")]);
    expect(batch.elements).toEqual([{ el: moved, base: 1, fields: ["x"], edited: ["x"] }]);
    expect(doc.collect([moved, rect("b")])).toEqual([]); // nothing new
  });

  it("sends a new element whole (all its properties), then only what changed before the room's answer", () => {
    const doc = newDoc();
    doc.start(1, []);
    const n = rect("n");
    const [batch] = doc.collect([n]);
    expect(batch.elements[0]).toMatchObject({ base: null, fields: ["id", "type", "x", "y", "strokeColor", "index"] });
    const [again] = doc.collect([edit(n, { x: 5 })]);
    expect(again.elements[0]).toMatchObject({ base: null, fields: ["x"] });
  });

  it("a batch leaving after an earlier one of the element landed: what only that one carried isn't sent again (someone may have changed it since)", () => {
    const doc = newDoc();
    const a = rect("a");
    doc.start(1, [a]);
    const moved = edit(a, { x: 40 });
    const [first] = doc.collect([moved]);
    const coloured = edit(moved, { strokeColor: "#f00" });
    const [second] = doc.collect([coloured]);
    expect(second.elements[0]).toMatchObject({ base: 1, fields: ["x", "strokeColor"] });
    // while the first is still on its way, the second carries the move too
    expect(doc.outgoing(second)[0].fields).toEqual(["x", "strokeColor"]);
    // the first landed (someone may move it over that): the second leaves with its own property only
    doc.receive(2, [{ ...moved, version: 2 }], {}, lookup([coloured]), first.id);
    expect(doc.outgoing(second)[0].fields).toEqual(["strokeColor"]);
    expect(second.elements[0].fields).toEqual(["x", "strokeColor"]); // the kept batch itself is unchanged
  });

  it("keeps its own change on top of someone else's newer one until the room answers", () => {
    const doc = newDoc();
    const a = rect("a");
    doc.start(1, [a]);
    const moved = edit(a, { x: 40 });
    doc.collect([moved]); // on its way
    // someone recoloured it first: the canvas takes the colour, keeps the move
    const theirs = { ...a, strokeColor: "#f00", version: 3, versionNonce: 9 };
    const shown = doc.receive(2, [theirs], {}, lookup([moved]));
    expect(shown.elements[0]).toMatchObject({ x: 40, strokeColor: "#f00" });
    // the room's answer to this tab's batch: its version, settled
    const merged = { ...theirs, x: 40, version: 4, versionNonce: 11 };
    const answer = doc.receive(3, [merged], {}, lookup(shown.elements), "b0");
    expect(answer.elements).toEqual([merged]);
    expect(doc.settled([merged])).toBe(true);
  });

  it("an edit not sent yet survives someone else's change of other properties", () => {
    const doc = newDoc();
    const a = rect("a");
    doc.start(1, [a]);
    const moved = edit(a, { x: 40 }); // not collected yet
    const theirs = { ...a, strokeColor: "#f00", version: 3, versionNonce: 9 };
    const shown = doc.receive(2, [theirs], {}, lookup([moved]));
    expect(shown.elements[0]).toMatchObject({ x: 40, strokeColor: "#f00" });
    const [batch] = doc.collect(shown.elements);
    expect(batch.elements[0]).toMatchObject({ base: 3, fields: ["x"] });
  });

  it("a batch sent again after a reconnect that the room had already is confirmed by its ack", () => {
    const doc = newDoc();
    const a = rect("a");
    doc.start(1, [a]);
    const moved = edit(a, { x: 40 });
    doc.collect([moved]);
    // the connection dropped before "applied"; the init after the reconnect has the room's version
    const stored = { ...moved, version: 3, versionNonce: 50 };
    const init = doc.receive(2, [stored], {}, lookup([moved]));
    expect(doc.inflight).toHaveLength(1);
    const settled = doc.acked("b0", lookup(init.elements));
    expect(settled.elements).toEqual([stored]);
    expect(doc.inflight).toEqual([]);
  });

  it("a refused batch is taken back (a new element is deleted again)", () => {
    const doc = newDoc();
    const a = rect("a");
    doc.start(1, [a]);
    const moved = edit(a, { x: 40 });
    const made = rect("n");
    doc.collect([moved, made]);
    const back = doc.refused("b0", lookup([moved, made]));
    expect(back.elements[0]).toEqual(a);
    expect(back.elements[1]).toMatchObject({ id: "n", isDeleted: true });
    expect(doc.collect([...back.elements])).toEqual([]);
  });

  it("a stamp without a change still goes (with the id as its field) so the canvas gets the room's stamp back", () => {
    const doc = newDoc();
    const a = rect("a");
    doc.start(1, [a]);
    const [batch] = doc.collect([edit(a, {})]);
    expect(batch.elements[0].fields).toEqual(["id"]);
    const state: SceneState = { seq: 1, elements: new Map([["a", a as El]]), doc: {} };
    const accepted = applyBatch(state, batch, { now: 1, stamp: () => 1 });
    expect(accepted.elements).toEqual([]); // the room changes nothing
    expect(doc.acked("b0", lookup([batch.elements[0].el])).elements).toEqual([a]);
  });

  it("starts from an older version: what differs on the canvas is sent (an edit made offline, before a reload)", () => {
    const doc = newDoc();
    const a = rect("a");
    doc.start(3, [a]);
    const offline = edit(a, { strokeColor: "#00f" });
    const [batch] = doc.collect([offline, rect("new")]);
    expect(batch.elements.map((change) => [change.el.id, change.base, change.fields])).toEqual([
      ["a", 1, ["strokeColor"]],
      ["new", null, ["id", "type", "x", "y", "strokeColor", "index"]],
    ]);
  });

  it("scene settings: sent when changed here, taken from the room otherwise", () => {
    const doc = newDoc();
    doc.start(1, [], { viewBackgroundColor: "#fff" });
    const [batch] = doc.collect([], { viewBackgroundColor: "#ff0" });
    expect(batch.doc).toEqual({ viewBackgroundColor: "#ff0" });
    expect(roomDoc(batch.doc!)).toEqual({ appState: { viewBackgroundColor: "#ff0" } });
    doc.localDoc({ viewBackgroundColor: "#ff0" });
    // someone else's colour while this tab's is on its way: this tab's stays
    expect(doc.receive(2, [], { viewBackgroundColor: "#0f0" }, () => undefined).doc).toEqual({});
    // the room's answer to it
    expect(doc.receive(3, [], { viewBackgroundColor: "#ff0" }, () => undefined, "b0").doc).toEqual({});
    expect(doc.receive(4, [], { viewBackgroundColor: "#00f" }, () => undefined).doc).toEqual({ viewBackgroundColor: "#00f" });
  });

  it("previews of others are shown, not sent", () => {
    const doc = newDoc();
    doc.start(1, []);
    const preview = rect("p");
    doc.shown(preview);
    expect(doc.collect([preview])).toEqual([]);
    doc.forget("p");
    expect(doc.pendingOn("p", () => undefined)).toBe(false);
  });

  it("a room change to a busy element waits for the end of the gesture and is merged then, never sent back", () => {
    const doc = newDoc();
    const t = rect("t", { type: "text", text: "hi" });
    doc.start(1, [t]);
    doc.busy = new Set(["t"]);
    const typing = edit(t, { text: "hi there" });
    const theirs = { ...t, strokeColor: "#f00", version: 2, versionNonce: 77 };
    expect(doc.receive(2, [theirs], {}, lookup([typing])).elements).toEqual([]); // the canvas keeps the typing
    expect(doc.collect([typing])).toEqual([]); // nothing goes during the gesture
    expect(doc.settled([typing])).toBe(false);
    doc.busy = new Set();
    const [merged] = doc.catchUp(lookup([typing]));
    expect(merged).toMatchObject({ text: "hi there", strokeColor: "#f00" });
    const [batch] = doc.collect([merged]);
    expect(batch.elements[0]).toMatchObject({ base: 2, fields: ["text"] });
  });

  it("an edit made while its earlier batches are answered stays (also on a new element)", () => {
    const doc = newDoc();
    doc.start(0, []);
    const n = rect("n", { width: 40 });
    doc.collect([n]); // b0
    const n1 = edit(n, { width: 82 });
    doc.collect([n1]); // b1, whole: the room doesn't have it yet
    const n2 = edit(n1, { width: 99 }); // not sent yet
    const first = doc.receive(1, [{ ...n, version: 2, versionNonce: 5 }], {}, lookup([n2]), "b0");
    expect(first.elements[0].width).toBe(99);
    const second = doc.receive(2, [{ ...n1, version: 3, versionNonce: 6 }], {}, lookup(first.elements), "b1");
    expect(second.elements[0].width).toBe(99);
    const [batch] = doc.collect(second.elements);
    expect(batch.elements[0]).toMatchObject({ base: 3, fields: ["width"] });
  });

  it("requeue: what the room didn't confirm is collected anew, with the latest values (a late batch can't undo a later edit)", () => {
    const doc = newDoc();
    const a = rect("a");
    doc.start(1, [a], { viewBackgroundColor: "#fff" });
    const x10 = edit(a, { x: 10 });
    doc.collect([x10], { viewBackgroundColor: "#ff0" });
    const x20 = edit(x10, { x: 20 });
    doc.collect([x20], { viewBackgroundColor: "#ff0" });
    doc.requeue();
    expect(doc.inflight).toEqual([]);
    const [again] = doc.collect([x20], { viewBackgroundColor: "#ff0" });
    expect(again.elements).toEqual([{ el: x20, base: 1, fields: ["x"], edited: ["x"] }]);
    expect(again.doc).toEqual({ viewBackgroundColor: "#ff0" });
    // the answer to an old batch changes nothing on the canvas
    expect(doc.acked("b0", lookup([x20])).elements).toEqual([]);
  });

  it("landed: a batch the room has (answer lost) is confirmed, only the rest goes again, and only what it edited here", () => {
    const doc = newDoc();
    const a = rect("a");
    doc.start(1, [a, rect("b")]);
    const moved = edit(a, { x: 10 });
    const [first] = doc.collect([moved, rect("b")]);
    const coloured = edit(moved, { strokeColor: "#f00" });
    const b2 = edit(rect("b"), { y: 9 });
    const [second] = doc.collect([coloured, b2]);
    expect(doc.pendingIds()).toEqual([first.id, second.id]);
    // reconnect: the room has the first; someone moved a on since (x 30), the second never arrived
    const own = doc.landed([first.id]);
    doc.requeue();
    const canvas = [coloured, b2];
    doc.receive(5, [{ ...moved, x: 30, version: 9, versionNonce: 90 }], undefined, lookup(canvas), null, own);
    const merged = doc.confirmedOf("a");
    expect(merged?.x).toBe(30);
    const [again] = doc.collect(canvas.map((el) => (el.id === "a" ? { ...el, x: 30, version: 10 } : el)));
    // a goes again with its colour only (the move landed, someone's newer x stays), b with its y
    expect(again.elements.map((change) => [change.el.id, change.fields, change.el.x])).toEqual([
      ["a", ["strokeColor"], 30],
      ["b", ["y"], 0],
    ]);
  });

  it("a deleted element whose create landed unanswered is not brought back", () => {
    const doc = newDoc();
    doc.start(1, []);
    const n = rect("n");
    const [made] = doc.collect([n]);
    const own = doc.landed([made.id]);
    doc.requeue();
    const deleted = { ...n, isDeleted: true, version: 5, versionNonce: 50 };
    const { elements } = doc.receive(3, [deleted], undefined, lookup([n]), null, own);
    expect(elements[0].isDeleted).toBe(true);
    expect(doc.collect([elements[0]])).toEqual([]);
  });

  it("restore (after a reload): unanswered batches wait again, landed ones are confirmed, the rest goes", () => {
    const first = newDoc();
    const a = rect("a");
    first.start(1, [a, rect("b")]);
    const moved = edit(a, { x: 10 });
    const b2 = edit(rect("b"), { y: 9 });
    const saved = [...first.collect([moved, rect("b")]), ...first.collect([moved, b2])];
    const again = newDoc();
    again.start(1, [a, rect("b")]);
    again.restore(saved);
    expect(again.pendingIds()).toEqual(saved.map((batch) => batch.id));
    const own = again.landed([saved[0].id]);
    again.requeue();
    again.receive(4, [{ ...moved, x: 30, version: 9, versionNonce: 90 }], undefined, lookup([moved, b2]), null, own);
    const [resent] = again.collect([{ ...moved, x: 30, version: 9, versionNonce: 90 }, b2]);
    expect(resent.elements.map((change) => [change.el.id, change.fields])).toEqual([["b", ["y"]]]);
  });

  it("splits a large change into batches of at most 1 MB, and leaves out an element too large to send", () => {
    const doc = newDoc();
    doc.start(1, []);
    const big = (id: string) => rect(id, { text: "x".repeat(400_000) });
    const batches = doc.collect([big("a"), big("b"), big("c"), rect("d")]);
    expect(batches.map((batch) => batch.elements.map((change) => change.el.id))).toEqual([["a", "b"], ["c", "d"]]);
    expect(batches.every((batch) => JSON.stringify(batch).length < 1_000_000)).toBe(true);
    const huge = rect("h", { text: "x".repeat(1_100_000) });
    expect(doc.collect([huge])).toEqual([]);
    expect([...doc.tooLarge]).toEqual(["h"]);
    const [small] = doc.collect([{ ...huge, text: "ok", version: 2 }]);
    expect(small.elements[0].el.id).toBe("h");
    expect(doc.tooLarge.size).toBe(0);
  });

  it("a large paste keeps bound elements in one batch (container and text, arrow and shapes, frame and children): the room keeps their bindings", () => {
    const doc = newDoc();
    doc.start(1, []);
    const box = rect("box", { boundElements: [{ id: "label", type: "text" }, { id: "arrow", type: "arrow" }] });
    const frame = rect("frame", { type: "frame" });
    const filler = Array.from({ length: 2_500 }, (_, i) => rect(`f${String(i).padStart(4, "0")}`));
    const label = rect("label", { type: "text", containerId: "box" });
    const target = rect("target", { boundElements: [{ id: "arrow", type: "arrow" }] });
    const arrow = rect("arrow", { type: "arrow", startBinding: { elementId: "box" }, endBinding: { elementId: "target" } });
    const child = rect("child", { frameId: "frame" });
    const batches = doc.collect([box, frame, ...filler, label, target, arrow, child]);
    const batchOf = (id: string) => batches.findIndex((batch) => batch.elements.some((change) => change.el.id === id));
    expect(new Set(["box", "label", "target", "arrow"].map(batchOf)).size).toBe(1);
    expect(batchOf("child")).toBe(batchOf("frame"));
    expect(batches.every((batch) => batch.elements.length <= 2_000)).toBe(true);
    expect(batches.flatMap((batch) => batch.elements)).toHaveLength(2_506);
    // through the room batch by batch: the box still has its text and arrow, the arrow its ends, the text its box
    const state: SceneState = { seq: 1, elements: new Map(), doc: {} };
    for (const batch of batches) {
      applyBatch(state, { id: batch.id, elements: doc.outgoing(batch) } as any, { now: 1, stamp: () => nonces++ });
    }
    expect(state.elements.get("box")!.boundElements).toEqual(box.boundElements);
    expect(state.elements.get("label")!.containerId).toBe("box");
    expect(state.elements.get("arrow")!.startBinding).toEqual({ elementId: "box" });
    expect(state.elements.get("child")!.frameId).toBe("frame");
  });

  it("an element held back before its batch left (its image isn't on the server) is this tab's again: collected anew, whole", () => {
    const doc = newDoc();
    doc.start(1, []);
    const img = rect("img", { type: "image", fileId: "f1" });
    const [batch] = doc.collect([rect("a"), img]);
    expect(doc.holdBack(batch, new Set(["img"]))).toBe(true);
    expect(batch.elements.map((change) => change.el.id)).toEqual(["a"]);
    expect(doc.settled([rect("a"), img])).toBe(false);
    const [again] = doc.collect([rect("a"), img]);
    expect(again.elements.map((change) => [change.el.id, change.base])).toEqual([["img", null]]);
    // a batch with nothing left is no longer waited for
    expect(doc.holdBack(again, new Set(["img"]))).toBe(false);
    expect(doc.pendingIds()).toEqual([batch.id]);
  });

  it("a held new element the scene already has (its save landed): nothing of it is put again (a deletion since stays)", () => {
    const r = (id: string, extra: Record<string, unknown> = {}): LiveEl => ({ id, type: "rectangle", version: 1, versionNonce: 1, x: 0, y: 0, ...extra });
    const held = { writer: "x", at: 1, elements: [{ el: r("n", { x: 5, version: 3 }), fields: null }], doc: {} };
    const deleted = r("n", { x: 5, isDeleted: true, version: 6 });
    expect(applyHeld(() => deleted, held).elements).toEqual([]);
    expect(sceneWithHeld(JSON.stringify({ elements: [deleted], appState: {} }), held).changed).toBe(false);
    // not there yet: made
    expect(applyHeld(() => undefined, held).elements.map((el) => el.id)).toEqual(["n"]);
  });

  it("held edits of bindings: what the holding tab bound and unbound goes onto the bindings the element has now (others' stay)", () => {
    const r = (id: string, boundElements: unknown): LiveEl => ({ id, type: "rectangle", version: 1, versionNonce: 1, x: 0, y: 0, boundElements });
    const loaded = new Map([["R", r("R", [{ id: "old", type: "arrow" }, { id: "gone", type: "arrow" }])]]);
    // the holding tab binds a1 and unbinds "gone"
    const canvas = [{ ...r("R", [{ id: "old", type: "arrow" }, { id: "a1", type: "arrow" }]), version: 2 }];
    const edits = heldEdits(canvas, loaded, { now: {}, loaded: {} });
    // meanwhile someone else bound a2 (the room's version)
    const room = { ...r("R", [{ id: "old", type: "arrow" }, { id: "gone", type: "arrow" }, { id: "a2", type: "arrow" }]), version: 3 };
    const put = applyHeld(() => room, { writer: "x", at: 1, ...edits });
    expect((put.elements[0].boundElements as Array<{ id: string }>).map((b) => b.id).sort((a, b) => a.localeCompare(b))).toEqual(["a1", "a2", "old"]);
    // saved without the scene open: the same
    const saved = JSON.parse(sceneWithHeld(JSON.stringify({ elements: [room], appState: {} }), { writer: "x", at: 1, ...edits }).json);
    expect(saved.elements[0].boundElements.map((b: { id: string }) => b.id).sort((a, b) => a.localeCompare(b))).toEqual(["a1", "a2", "old"]);
  });

  it("heldEdits / applyHeld: what a holding tab changed is kept apart and put back on top of another canvas", () => {
    const r = (id: string, extra: Record<string, unknown> = {}): LiveEl => ({ id, type: "rectangle", version: 1, versionNonce: 1, x: 0, y: 0, ...extra });
    const loaded = new Map([["a", r("a", { x: 10 })], ["b", r("b")], ["c", r("c")]]);
    const canvas = [r("a", { x: 10 }), r("b", { y: 5, version: 2, versionNonce: 7 }), r("c", { y: 9, version: 2 }), r("e")];
    const edits = heldEdits(canvas, loaded, { now: { viewBackgroundColor: "#000" }, loaded: { viewBackgroundColor: "#fff" } });
    expect(edits.elements.map(({ el, fields }) => [el.id, fields])).toEqual([["b", ["y"]], ["c", ["y"]], ["e", null]]);
    expect(edits.doc).toEqual({ viewBackgroundColor: "#000" });
    // another canvas: b moved elsewhere by someone (x 30), c gone (someone's unsent element), e not there
    const other = new Map([["b", r("b", { x: 30, version: 4 })]]);
    const put = applyHeld((id) => other.get(id), { writer: "x", at: 1, ...edits });
    expect(put.elements.map((el) => [el.id, el.x, el.y])).toEqual([["b", 30, 5], ["e", 0, 0]]);
    expect(put.elements[0].version).toBe(5);
    expect(put.doc).toEqual({ viewBackgroundColor: "#000" });
    expect(applyHeld(() => undefined, null)).toEqual({ elements: [], doc: {} });
  });

  it("kept comments and fonts are added to the scene's (each by id), never put in place of them", () => {
    const json = JSON.stringify({ type: "excalidraw", elements: [], appState: {}, kurviqComments: [comment("c-room", 1)], kurviqFonts: [{ id: 7, family: "Room" }] });
    const held = { writer: "x", at: 1, elements: [], doc: { kurviqComments: [comment("c-held", 2)], kurviqFonts: [{ id: 9, family: "Held" }] } };
    const data = JSON.parse(sceneWithHeld(json, held).json);
    expect(data.kurviqComments.map((c: { id: string }) => c.id)).toEqual(["c-room", "c-held"]);
    expect(data.kurviqFonts).toEqual([{ id: 7, family: "Room" }, { id: 9, family: "Held" }]);
    // onto a canvas (the open scene's session): the same, against the comments it shows
    const put = applyHeld(() => undefined, held, { kurviqComments: [comment("c-room", 1)] });
    expect((put.doc.kurviqComments as Array<{ id: string }>).map((c) => c.id)).toEqual(["c-room", "c-held"]);
  });

  it("sceneWithHeld: kept edits on top of a scene's JSON (settings in appState, lists at the top), nothing left: unchanged", () => {
    const r = (id: string, extra: Record<string, unknown> = {}): LiveEl => ({ id, type: "rectangle", version: 1, versionNonce: 1, x: 0, y: 0, ...extra });
    const json = JSON.stringify({ type: "excalidraw", elements: [r("a", { x: 7, version: 3 })], appState: { gridSize: 20 }, kurviqComments: [] });
    const held = { writer: "x", at: 1, elements: [{ el: r("a", { y: 5, version: 2 }), fields: ["y"] }, { el: r("n"), fields: null }], doc: { viewBackgroundColor: "#000", kurviqComments: [comment("c-held")] } };
    const put = sceneWithHeld(json, held);
    const data = JSON.parse(put.json);
    expect(put.changed).toBe(true);
    expect(data.elements.map((el: LiveEl) => [el.id, el.x, el.y])).toEqual([["a", 7, 5], ["n", 0, 0]]);
    expect(data.elements[0].version).toBe(4);
    expect(data.appState).toEqual({ gridSize: 20, viewBackgroundColor: "#000" });
    expect(data.kurviqComments).toEqual([comment("c-held")]);
    expect(data.type).toBe("excalidraw");
    expect(put.left).toBeNull();
    // a change to an element the scene doesn't have (another tab's, not sent yet): left over, under its writer
    const waiting = sceneWithHeld(json, { writer: "x", at: 1, elements: [{ el: r("gone", { y: 1 }), fields: ["y"] }], doc: {} });
    expect(waiting.changed).toBe(false);
    expect(waiting.left).toEqual({ writer: "x", at: 1, elements: [{ el: r("gone", { y: 1 }), fields: ["y"] }], doc: {} });
  });

  it("foreignCopyFix: another tab's copy gives way to the room's version; changes made here since stay", () => {
    const r = (id: string, extra: Record<string, unknown> = {}): LiveEl => ({ id, type: "rectangle", version: 1, versionNonce: 1, x: 0, y: 0, ...extra });
    // the copy: a moved (x 10), c new (someone's unsent), d: the room has it, the copy not
    const loaded = new Map([["a", r("a", { x: 10, version: 2 })], ["b", r("b")], ["c", r("c")]]);
    // here since: b moved (y 5), e made; the background as loaded
    const canvas = [r("a", { x: 10, version: 2 }), r("b", { y: 5, version: 2, versionNonce: 7 }), r("c"), r("e")];
    const base = { elements: [r("a"), r("b"), r("d")], doc: { viewBackgroundColor: "#fff" } };
    const fix = foreignCopyFix(canvas, loaded, base, { now: { viewBackgroundColor: "#000" }, loaded: { viewBackgroundColor: "#000" } });
    const byId = new Map(fix.elements.map((el) => [el.id, el]));
    expect(byId.get("a")).toEqual(r("a"));
    expect(byId.get("b")).toMatchObject({ x: 0, y: 5, version: 2, versionNonce: 7 });
    expect(byId.has("e")).toBe(false); // left as it is on the canvas
    expect(byId.get("d")).toEqual(r("d"));
    expect(fix.remove).toEqual(["c"]);
    expect(fix.doc).toEqual({ viewBackgroundColor: "#fff" });
  });

  it("savedToRestore: this tab's list and gone tabs' lists on the start version; open tabs' stay, stale ones go", () => {
    const list = (id: string, seq: number, at: number) => ({ seq, at, batches: [{ id, elements: [] }] });
    const { batches, drop } = savedToRestore(
      [
        ["me", list("mine", 5, 2)],
        ["gone", list("gone", 5, 1)],
        ["gone-old", list("stale", 4, 0)],
        ["open", list("theirs", 5, 3)],
        ["broken", { nonsense: true }],
      ],
      { tab: "me", base: "5", alive: (owner) => owner === "open", now: 10 },
    );
    expect(batches.map((batch) => batch.id)).toEqual(["gone", "mine"]);
    // a closed tab's list on another version waits for a tab starting from that one (as long as the room keeps its batch ids)
    expect(drop).toEqual(["me", "gone", "broken"]);
    expect(savedToRestore([["gone-old", list("stale", 4, 0)]], { tab: "me", base: "5", alive: () => false, now: 8 * 24 * 3_600_000 }).drop).toEqual([]);
    expect(savedToRestore([["gone-old", list("stale", 4, 0)]], { tab: "me", base: "5", alive: () => false, now: 60 * 24 * 3_600_000 }).drop).toEqual(["gone-old"]);
    // this tab's own list on another version (the session let go meanwhile): dropped, not asked about
    expect(savedToRestore([["me", list("mine", 4, 2)]], { tab: "me", base: "5", alive: () => false, now: 10 })).toEqual({ batches: [], kept: [], drop: ["me"] });
  });

  it("settles when the room has the same comments and fonts in its own form (no empty list, every font ever used)", () => {
    const doc = newDoc();
    const font = { id: "f-a", family: "A" };
    doc.start(3, [], { viewBackgroundColor: "#fff" }); // a base without comments or fonts
    const local = { viewBackgroundColor: "#fff", kurviqComments: [], kurviqFonts: [font] };
    const [batch] = doc.collect([], local);
    expect(batch.doc).toEqual({ kurviqFonts: [font] });
    doc.localDoc(local);
    doc.acked(batch.id, () => undefined);
    expect(doc.settled([])).toBe(true);
    // the room's list grows (someone used another font): still the same here
    doc.localDoc(local);
    doc.receive(4, [], { kurviqFonts: [font, { id: "f-b", family: "B" }] }, () => undefined);
    doc.localDoc(local);
    expect(doc.settled([])).toBe(true);
    expect(doc.collect([], local)).toEqual([]);
  });

  it("splits a huge change into parts", () => {
    const doc = newDoc();
    doc.start(1, []);
    const many = Array.from({ length: 4_500 }, (_, i) => rect(`e${i}`));
    expect(doc.collect(many).map((batch) => batch.elements.length)).toEqual([2_000, 2_000, 500]);
  });
});

describe("starting a session from the controller's base", () => {
  const now = { elements: [rect("a")], doc: {} };
  it("not dirty: the canvas is the base", async () => {
    const doc = newDoc();
    expect(await startLive(doc, { base: "7", dirty: false }, now, () => Promise.reject(new Error("unused")))).toBe(true);
    expect(doc.seq).toBe(7);
    expect(doc.collect(now.elements)).toEqual([]);
  });
  it("dirty: the base is loaded (tried again), the canvas' changes against it go", async () => {
    const doc = newDoc();
    let calls = 0;
    const load = async () => {
      calls += 1;
      if (calls < 2) {
        throw new Error("offline");
      }
      return { elements: [{ ...rect("a"), x: 5 }], doc: {} };
    };
    const offline = [{ ...rect("a"), version: 2, versionNonce: 9 }];
    expect(await startLive(doc, { base: "7", dirty: true }, { elements: offline, doc: {} }, load, { wait: async () => {} })).toBe(true);
    expect(doc.collect(offline)[0].elements[0]).toMatchObject({ base: 1, fields: ["x"] });
  });
  it("no base, or a base that can't be read: no session (never the whole canvas as new)", async () => {
    const doc = newDoc();
    expect(await startLive(doc, { base: null, dirty: true }, now, () => Promise.reject(new Error("unused")))).toBe(false);
    expect(await startLive(doc, { base: "7", dirty: true }, now, () => Promise.reject(new Error("gone")), { wait: async () => {} })).toBe(false);
    expect(doc.seq).toBeNull();
  });
});

describe("bindings (boundElements) of two people at once", () => {
  const shape = (bound: unknown) => ({ ...rect("s"), version: 3, boundElements: bound }) as El;
  it("the room keeps both arrows bound to the same shape", () => {
    const arrow = (id: string) => [id, { ...rect(id), type: "arrow", index: `b${id}` } as El] as const;
    const state: SceneState = { seq: 0, elements: new Map([["s", shape(null)], arrow("arrow1"), arrow("arrow2")]), doc: {} };
    let n = 10;
    const bindTo = (arrow: string) => {
      const el = { ...shape([{ id: arrow, type: "arrow" }]), version: 4, versionNonce: n++ };
      return { el, base: 3, fields: ["boundElements"], bound: boundDelta(null, el.boundElements) };
    };
    applyBatch(state, { id: "one", elements: [bindTo("arrow1")] }, { now: 1, stamp: () => ++n });
    applyBatch(state, { id: "two", elements: [bindTo("arrow2")] }, { now: 2, stamp: () => ++n });
    expect((state.elements.get("s")!.boundElements as { id: string }[]).map((b) => b.id)).toEqual(["arrow1", "arrow2"]);
  });
  it("an unbinding removes only that arrow", () => {
    expect(applyBound([{ id: "a1" }, { id: "a2" }, { id: "a3" }], boundDelta([{ id: "a1" }, { id: "a2" }], [{ id: "a2" }]))).toEqual([{ id: "a2" }, { id: "a3" }]);
    expect(applyBound([{ id: "a1" }], { add: [], remove: ["a1"] })).toBeNull();
  });
  it("the tab sends what it added and removed, and keeps the room's other bindings on top of its own", () => {
    const doc = newDoc();
    const s = shape([{ id: "a1", type: "arrow" }]);
    doc.start(1, [s]);
    const mine = { ...s, boundElements: [{ id: "a1", type: "arrow" }, { id: "a2", type: "arrow" }], version: 4, versionNonce: 40 };
    const [batch] = doc.collect([mine]);
    expect(batch.elements[0].bound).toEqual({ add: [{ id: "a2", type: "arrow" }], remove: [] });
    const theirs = { ...s, boundElements: [{ id: "a1", type: "arrow" }, { id: "a3", type: "arrow" }], version: 4, versionNonce: 41 };
    const [shown] = doc.receive(2, [theirs], {}, lookup([mine])).elements;
    expect((shown.boundElements as { id: string }[]).map((b) => b.id)).toEqual(["a1", "a3", "a2"]);
  });
});

describe("doc fields", () => {
  it("fonts: the tab's are the room's when the room has each; no list = an empty one", () => {
    const a = { id: "f-a", family: "A" };
    const b = { id: "f-b", family: "B" };
    expect(sameDocField("kurviqFonts", [a], [b, a])).toBe(true);
    expect(sameDocField("kurviqFonts", [a, b], [a])).toBe(false);
    expect(sameDocField("kurviqComments", [], undefined)).toBe(true);
    expect(sameDocField("kurviqComments", [{ id: "c" }], undefined)).toBe(false);
    expect(sameDocField("viewBackgroundColor", "#fff", "#fff")).toBe(true);
  });
});

describe("the link hint", () => {
  const hint = (active: boolean) =>
    runModule(new URL("../src/online/linkHint.ts", import.meta.url), {
      "../externalStore": { createStore: (value: unknown) => ({ value, set(next: unknown) { this.value = next; } }) },
      "../spaces": { isCloudSpace: (space: string) => space.startsWith("c:") },
      "../storage": { currentSpace: "c:u1" },
      "./drive": { connection: { isActive: () => active }, pickerAvailable: () => true, sharedFileId: null },
    });
  it("is not offered in a Kurviq cloud space (its scenes are not in Drive)", () => {
    const mod = hint(true);
    mod.offerSharedLookup("New scene");
    expect(mod.linkHint.value).toBeNull();
    mod.offerSharedLookup("New scene", "g:u1");
    expect(mod.linkHint.value).toBe("New scene");
  });
});

describe("liveDoc helpers", () => {
  it("fieldsBetween counts the z-order, not the stamps", () => {
    expect(fieldsBetween(rect("a"), { ...rect("a", { index: "a9" }), version: 5, versionNonce: 7 })).toEqual(["index"]);
  });
  it("overlay takes this tab's properties (a removed one removed)", () => {
    const mine = rect("a", { x: 9 });
    delete mine.strokeColor;
    expect(overlay(rect("a", { y: 3 }), mine, ["x", "strokeColor"])).toMatchObject({ x: 9, y: 3 });
    expect(overlay(rect("a"), mine, ["strokeColor"]).strokeColor).toBeUndefined();
  });
  it("flatDoc / roomDoc", () => {
    expect(flatDoc({ appState: { viewBackgroundColor: "#fff" }, kurviqComments: [1] })).toEqual({ viewBackgroundColor: "#fff", kurviqComments: [1] });
    expect(roomDoc({ viewBackgroundColor: "#fff", kurviqFonts: [] })).toEqual({ appState: { viewBackgroundColor: "#fff" }, kurviqFonts: [] });
  });
});

describe("live presence", () => {
  const me = { id: "c1", userId: "u1", name: "Anna", avatar: null, color: "#e03131", role: "owner" as const };
  const ben = { id: "c2", userId: "u2", name: "Ben", avatar: "https://x/b.png", color: "#1971c2", role: "write" as const };

  it("everyone as Excalidraw's collaborators: cursor, selection, idle state, avatar", () => {
    const map = collaboratorsOf(me, [{ person: ben, pointer: { x: 1, y: 2, tool: "laser", button: "down" }, selection: ["e1"], state: "idle" }], "active");
    expect(map.get("c1")).toMatchObject({ isCurrentUser: true, username: "Anna" });
    expect(map.get("c2")).toMatchObject({ id: "u2", socketId: "c2", avatarUrl: "https://x/b.png", pointer: { x: 1, y: 2, tool: "laser" }, button: "down", selectedElementIds: { e1: true }, userState: "idle" });
  });

  it("no cursor for someone away or whose pointer left", () => {
    expect(collaboratorsOf(null, [{ person: ben, pointer: { x: 1, y: 2, tool: "pointer", button: "up" }, state: "away" }], "active").get("c2")).not.toHaveProperty("pointer");
    expect(collaboratorsOf(null, [{ person: ben, pointer: { x: 1, y: 2, tool: "pointer", button: "up", gone: true } }], "active").get("c2")).not.toHaveProperty("pointer");
  });

  it("follow: the followed viewport fits and is centred", () => {
    const viewport = viewportOf({ scrollX: -100, scrollY: -50, zoom: { value: 2 }, width: 800, height: 600 });
    expect(viewport).toEqual({ x: 100, y: 50, width: 400, height: 300, zoom: 2 });
    const view = followView(viewport, 800, 600);
    expect(view.zoom).toBe(2);
    expect(view.scrollX).toBe(-100);
    expect(view.scrollY).toBe(-50);
    expect(viewportChange(viewport, { ...viewport })).toBeNull();
    expect(viewportChange(viewport, { ...viewport, x: 120 })).toMatchObject({ x: 120 });
  });

  it("gestures: what is being drawn, dragged or typed in", () => {
    expect([...gestureIds({ newElement: { id: "n" } })]).toEqual(["n"]);
    expect([...gestureIds({ selectedElementsAreBeingDragged: true, selectedElementIds: { a: true, b: false } })]).toEqual(["a"]);
    expect(gestureIds({ selectedElementIds: { a: true } }).size).toBe(0);
  });

  it("z-order, missing images, backoff, url", () => {
    expect([rect("b", { index: "a1" }), rect("a", { index: "a1" }), rect("c", { index: "a0" })].sort(byIndex).map((e) => e.id)).toEqual(["c", "a", "b"]);
    expect(missingFiles([{ type: "image", fileId: "f1" }, { type: "image", fileId: "f2" }, { type: "image", fileId: "f3", isDeleted: true }], (id) => id === "f2")).toEqual(["f1"]);
    // the server's rule (scenesJson.ts liveFileIdOf): any live element's fileId, whatever its type
    expect(missingFiles([{ type: "embeddable", fileId: "f4" }], () => false)).toEqual(["f4"]);
    expect(backoff(20, () => 1)).toBe(30_000);
    // QA: 2.5 s of server restart showed "reconnecting" for 10 s; the first retries come quickly now (0.5 s, 1 s, 2 s, ±25 %)
    expect([1, 2, 3].map((attempt) => backoff(attempt, () => 0.5))).toEqual([500, 1_000, 2_000]);
    expect([1, 2, 3].map((attempt) => [backoff(attempt, () => 0), backoff(attempt, () => 1)])).toEqual([[375, 625], [750, 1_250], [1_500, 2_500]]);
    // then the doubling curve with jitter as before (no hammering of a server that stays down)
    expect([4, 5, 6, 7, 8].map((attempt) => [backoff(attempt, () => 0), backoff(attempt, () => 1)])).toEqual([[2_000, 4_000], [2_000, 4_000], [4_000, 8_000], [8_000, 16_000], [15_000, 30_000]]);
    expect(liveUrl({ protocol: "https:", host: "kurviq.com" }, "abc")).toBe("wss://kurviq.com/api/scenes/abc/live");
    expect(liveUrl({ protocol: "http:", host: "localhost:8790" }, "abc")).toBe("ws://localhost:8790/api/scenes/abc/live");
  });
});

describe("the live chip", () => {
  const view = { status: "live" as const, others: 0, waiting: 0, readOnly: null, notice: null, reload: false };
  it("says what matters", () => {
    expect(liveChipText(view)).toBeNull();
    expect(liveChipText({ ...view, others: 2 })).toBe("Live · 2 here");
    expect(liveChipText({ ...view, status: "offline", waiting: 3 })).toBe("Offline · 3 changes waiting");
    expect(liveChipText({ ...view, status: "reconnecting", waiting: 1 })).toBe("Reconnecting · 1 change waiting");
    expect(liveChipText({ ...view, readOnly: "Read-only" })).toBe("Read-only");
    expect(liveChipText({ ...view, status: "off", reload: true })).toBe("Kurviq was updated");
  });
});

describe("the controller and a live scene", () => {
  it("leaves a live scene to the room: no push while the session owns it, its base follows the room", async () => {
    const { controller, drive, editor } = await controllerHarness({ online: true, setup: (parts) => syncedScene(parts, "A", [el("a1")]) });
    await controller.open("A");
    await flush();
    let owned = false;
    const flushed: string[] = [];
    controller.liveHooks = {
      owns: (name: string) => owned && name === "A",
      flush: async (name: string) => {
        flushed.push(name);
        return { saved: "confirmed", version: "42" };
      },
    };
    const took = await controller.liveTakeOver("A", () => (owned = true));
    expect(took).toEqual({ base: expect.any(String), dirty: false });
    // the user draws: the room gets it, not the controller's push
    editor.draw(el("a2"));
    drive.calls.length = 0;
    await controller.syncNow({ refresh: true });
    await flush();
    expect(drive.calls.filter((call) => call !== "list")).toEqual([]);
    expect(controller.getState().dirty).toBe(true);
    // the room confirmed everything: saved, at the room's seq
    controller.liveAdopt("A", "42", true);
    expect(controller.getState().dirty).toBe(false);
    expect(controller.statusOf("A")).toBe("synced");
    // a save (an agent's flush, the user's "save") waits for the room
    editor.draw(el("a3"));
    await controller.save();
    expect(flushed).toEqual(["A"]);
    // let go: the controller's own sync resumes from the room's seq (and merges what the room didn't confirm)
    owned = false;
    drive.calls.length = 0;
    await controller.syncNow({ refresh: true });
    await flush();
    expect(drive.calls).toContain("save");
  });
});

describe("heldDraws (round 4, A3#4)", () => {
  it("elements, scene settings and fonts are drawing; comments alone are not", () => {
    const at = 1;
    expect(heldDraws({ at, elements: [], doc: { kurviqComments: [{ id: "c" }] } })).toBe(false);
    expect(heldDraws({ at, elements: [], doc: { viewBackgroundColor: "#000000" } })).toBe(true);
    expect(heldDraws({ at, elements: [], doc: { kurviqFonts: [{ family: "x" }] } })).toBe(true);
    expect(heldDraws({ at, elements: [{ el: { id: "a" }, fields: ["x"] }], doc: {} })).toBe(true);
    expect(heldDraws(null)).toBe(false);
  });
});
