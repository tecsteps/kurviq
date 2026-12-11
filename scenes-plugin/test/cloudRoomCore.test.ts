// The cloud scene room's rules (online/server/src/room/core.ts): stamping,
// per-property rebase, whole-batch refusal, reference and index repair, doc
// merges, and whole-scene saves as batches.
import { describe, expect, it } from "vitest";

import { applyBatch, batchOfScene, BatchRefused, LIMITS, mergeDoc, orderedElements, rebased, repairedReferences, sceneBytes } from "../../online/server/src/room/core";

import type { El, SceneState } from "../../online/server/src/room/core";

const el = (id: string, extra: Partial<El> = {}): El => ({
  id,
  type: "rectangle",
  version: 1,
  versionNonce: 1,
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  strokeColor: "#000",
  index: `a${id}`,
  ...extra,
});

const stateOf = (...elements: El[]): SceneState => ({ seq: 0, elements: new Map(elements.map((e) => [e.id, e])), doc: {} });

let nonce = 100;
const opts = { now: 1_000, stamp: () => ++nonce };

describe("applyBatch", () => {
  it("stamps accepted elements above both versions", () => {
    const state = stateOf(el("1", { version: 5 }));
    const { elements } = applyBatch(state, { id: "b", elements: [{ el: el("1", { version: 3, x: 50 }), base: 5 }] }, opts);
    expect(elements[0].version).toBe(6);
    expect(elements[0].x).toBe(50);
    expect(elements[0].updated).toBe(1_000);
    expect(state.elements.get("1")!.x).toBe(50);
  });

  it("rebases a change made on an older version: only the tab's properties", () => {
    // the room has a new colour (version 7); the tab moved the shape, based on version 5
    const state = stateOf(el("1", { version: 7, strokeColor: "#f00" }));
    const { elements, changed } = applyBatch(state, { id: "b", elements: [{ el: el("1", { version: 6, x: 99, strokeColor: "#000" }), base: 5, fields: ["x"] }] }, opts);
    expect(elements[0]).toMatchObject({ x: 99, strokeColor: "#f00", version: 8 });
    expect(changed["1"]).toEqual(["x"]);
  });

  it("takes the whole element when it is based on the room's version", () => {
    const state = stateOf(el("1", { version: 7 }));
    applyBatch(state, { id: "b", elements: [{ el: el("1", { version: 8, x: 5, strokeColor: "#0f0" }), base: 7, fields: ["x"] }] }, opts);
    expect(state.elements.get("1")).toMatchObject({ x: 5, strokeColor: "#0f0" });
  });

  it("skips elements whose content didn't change (a stamp only)", () => {
    const state = stateOf(el("1", { version: 4 }));
    const { elements } = applyBatch(state, { id: "b", elements: [{ el: el("1", { version: 9, versionNonce: 77 }) }] }, opts);
    expect(elements).toEqual([]);
    expect(state.elements.get("1")!.version).toBe(4);
  });

  it("records new elements as added and deletions as isDeleted", () => {
    const state = stateOf(el("1"));
    const { changed } = applyBatch(state, { id: "b", elements: [{ el: el("2") }, { el: el("1", { isDeleted: true, version: 2 }) }] }, opts);
    expect(changed).toEqual({ "2": ["added"], "1": ["isDeleted"] });
  });

  it("refuses a batch with an invalid element whole, and changes nothing", () => {
    const state = stateOf(el("1"));
    expect(() => applyBatch(state, { id: "b", elements: [{ el: el("1", { x: 7, version: 2 }) }, { el: { id: "", type: "x" } as any }] }, opts)).toThrow(BatchRefused);
    expect(state.elements.get("1")!.x).toBe(0);
  });

  it("refuses more elements than a scene may have", () => {
    const state = stateOf();
    for (let i = 0; i < LIMITS.elementsPerScene; i++) {
      state.elements.set(`e${i}`, el(`e${i}`, { index: `a${i}` }));
    }
    expect(() => applyBatch(state, { id: "b", elements: [{ el: el("new") }] }, opts)).toThrow(/limit of 20,000 elements/);
  });

  it("refuses a change that makes the scene's drawing data larger than its limit, not one that makes it smaller", () => {
    const big = "x".repeat(900_000);
    const state = stateOf();
    const count = Math.floor(LIMITS.sceneBytes / 900_000);
    for (let i = 0; i < count; i++) {
      state.elements.set(`e${i}`, el(`e${i}`, { index: `a${i}`, customData: { big } } as Partial<El>));
    }
    expect(sceneBytes(state.elements)).toBeGreaterThan(LIMITS.sceneBytes - 900_000);
    expect(() => applyBatch(state, { id: "b", elements: [{ el: el("new", { customData: { big } } as Partial<El>) }] }, opts)).toThrow(/size limit/);
    expect(state.elements.has("new")).toBe(false);
    // smaller: passes even though the scene stays near its limit
    const smaller = applyBatch(state, { id: "c", elements: [{ el: el("e0", { index: "a0", version: 2, customData: {} } as Partial<El>) }] }, opts);
    expect(smaller.elements).toHaveLength(1);
    // a small new element still fits after that
    expect(applyBatch(state, { id: "d", elements: [{ el: el("small") }] }, opts).elements).toHaveLength(1);
  });

  it("repairs references to missing elements", () => {
    const state = stateOf(el("box", { isDeleted: true }));
    const arrow = el("arrow", { type: "arrow", startBinding: { elementId: "box", focus: 0, gap: 1 }, endBinding: null });
    const text = el("t", { type: "text", containerId: "gone" });
    const { elements } = applyBatch(state, { id: "b", elements: [{ el: arrow }, { el: text }] }, opts);
    const byId = new Map(elements.map((e) => [e.id, e]));
    expect(byId.get("arrow")!.startBinding).toBeNull();
    expect(byId.get("t")!.containerId).toBeNull();
  });

  it("gives clashing or missing indices a free place on top", () => {
    const state = stateOf(el("1", { index: "a1" }), el("2", { index: "a2" }));
    const { elements } = applyBatch(state, { id: "b", elements: [{ el: el("3", { index: "a1" }) }, { el: el("4", { index: null }) }] }, opts);
    const indices = elements.map((e) => e.index as string);
    expect(new Set([...indices, "a1", "a2"]).size).toBe(4);
    for (const index of indices) {
      expect(index > "a2").toBe(true);
    }
  });
});

describe("rebased", () => {
  it("removes a property the tab removed", () => {
    const stored = el("1", { version: 3, link: "https://x" });
    expect(rebased(stored, { el: el("1"), base: 1, fields: ["link"] }).link).toBeUndefined();
  });
});

describe("repairedReferences", () => {
  it("keeps bound elements that exist", () => {
    const elements = new Map([["a", el("a")]]);
    expect(repairedReferences(el("x", { boundElements: [{ id: "a", type: "arrow" }] }), elements)).toBeNull();
    expect(repairedReferences(el("x", { boundElements: [{ id: "a", type: "arrow" }, { id: "b", type: "text" }] }), elements)!.boundElements).toEqual([{ id: "a", type: "arrow" }]);
  });
});

describe("mergeDoc", () => {
  it("merges comments by id (the newer change wins) and keeps only known settings", () => {
    const comment = (id: string, u: number, text: string) => ({ id, thread: id, by: { name: "A", key: "0123456789abcdef" }, text, at: 1, u, pin: { x: 0, y: 0 } });
    const stored = { kurviqComments: [comment("c1aaaa", 1, "old"), comment("c2aaaa", 1, "two")] };
    const out = mergeDoc(stored, { kurviqComments: [comment("c1aaaa", 2, "new")], appState: { viewBackgroundColor: "#eee", name: "ignored" } });
    expect((out.kurviqComments as any[]).map((c) => [c.id, c.text])).toEqual([["c1aaaa", "new"], ["c2aaaa", "two"]]);
    expect(out.appState).toEqual({ viewBackgroundColor: "#eee" });
  });

  it("returns nothing when nothing changed", () => {
    expect(mergeDoc({ appState: { gridSize: 20 } }, { appState: { gridSize: 20 } })).toEqual({});
  });
});

describe("batchOfScene", () => {
  it("is the difference to the room: changed, new and dropped elements", () => {
    const state = stateOf(el("same"), el("moved"), el("dropped"));
    const batch = batchOfScene(state, { elements: [el("same", { version: 9 }), el("moved", { x: 1 }), el("new")] }, "save-1");
    expect(batch.elements!.map((c) => [c.el.id, !!c.el.isDeleted])).toEqual([["moved", false], ["new", false], ["dropped", true]]);
  });
});

describe("orderedElements", () => {
  it("sorts by index, then id", () => {
    expect(orderedElements([el("b", { index: "a1" }), el("a", { index: "a1" }), el("c", { index: "a0" })]).map((e) => e.id)).toEqual(["c", "a", "b"]);
  });
});
