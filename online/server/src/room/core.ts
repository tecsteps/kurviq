// The scene room's rules, without sockets, storage or timers: what a batch of
// changes does to a scene (specs/2026-12-10-cloud-scenes-concept.html,
// "Real-time collaboration"). The room (./room.ts) and the whole-scene saves
// of the API (../scenes.ts) both go through applyBatch, so there is one rule
// for every write.
//
// - The room orders: every accepted element gets a new version stamp, one
//   above both what the room had and what the tab sent, so the last change to
//   reach the room wins and every tab's reconcile takes it.
// - A change carries the version it was based on. If the element changed in
//   the room since then, only the properties the tab changed are applied on
//   top (per-property rebase): moving a shape offline doesn't undo someone's
//   new colour.
// - A batch is accepted whole or refused whole, with a reason.
// - References to elements that don't exist (bound arrows, text in a
//   container, frames) are repaired here, not in the tabs.

import { generateKeyBetween } from "fractional-indexing";

import { applyBound } from "../../../../scenes-mcp/boundElements.mjs";
import { changedFields, normalize } from "../../../../scenes-mcp/elementContent.mjs";
import { changeBytes, ELEMENT_BYTES } from "../../../../scenes-mcp/elementSize.mjs";
import { mergeComments } from "../../../../scenes-mcp/sceneComments.mjs";

export type El = {
  id: string;
  type: string;
  version: number;
  versionNonce: number;
  isDeleted?: boolean;
  index?: string | null;
  updated?: number;
  [key: string]: unknown;
};

/** everything of a scene that is not an element or an image (scene JSON's top-level fields) */
export type Doc = {
  appState?: Record<string, unknown>;
  kurviqComments?: unknown[];
  kurviqFonts?: unknown[];
};

export type SceneState = {
  seq: number;
  elements: Map<string, El>;
  doc: Doc;
};

/**
 * One element of a batch: the element as the tab has it, the version it was
 * based on, the properties it changed, and for `boundElements` what it added
 * and removed (two people binding to the same shape at once keep both).
 */
export type ElementChange = { el: El; base?: number | null; fields?: string[] | null; bound?: { add?: unknown[]; remove?: string[] } | null };

export type Batch = {
  /** the tab's id of this batch: a batch sent twice is accepted once */
  id: string;
  elements?: ElementChange[];
  /** changed top-level fields (appState: only the keys that changed) */
  doc?: Doc;
};

export type Accepted = {
  /** the new elements as stored (stamped) */
  elements: El[];
  /** the doc fields that changed, with their merged values */
  doc: Doc;
  /** what changed, per element id: its changed properties ("added" for a new one) */
  changed: Record<string, string[]>;
};

export const LIMITS = {
  elementsPerScene: 20_000,
  /** a live update (whole-scene saves are bounded by elementsPerScene and sceneBytes) */
  elementsPerBatch: 5_000,
  /** an element change (with its bindings delta), as UTF-8 JSON (../../../../scenes-mcp/elementSize.mjs, the app keeps larger ones) */
  elementBytes: ELEMENT_BYTES,
  /** all elements of a scene together (as UTF-8 JSON, without images): a scene stays loadable, exportable, fits a whole save, and its init stays well below a socket's limit (../live.ts BACKPRESSURE) */
  sceneBytes: 25_000_000,
  docBytes: 2_000_000,
  idLength: 100,
};

/** the scene settings (appState keys) a scene keeps */
export const APP_STATE_KEYS = new Set([
  "viewBackgroundColor",
  "gridSize",
  "gridStep",
  "gridModeEnabled",
  "lockedMultiSelections",
  "kurviqPresentation",
  "kurviqPresentationAt",
]);

export class BatchRefused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/**
 * JSON text Postgres' jsonb can't store: a U+0000 or a lone surrogate (as
 * JSON.stringify writes them: an escape not preceded by an escaped backslash).
 * Paired surrogates are written as they are, never as escapes.
 */
const UNSTORABLE = /(?:^|[^\\])(?:\\\\)*\\u(?:0000|d[89a-f])/i;
export const unstorable = (json: string) => UNSTORABLE.test(json);

/** same content, whatever the version stamps say (a rebased element keeps the room's stamp until it is stamped again) */
export const sameElement = (a: El | undefined, b: El | undefined) =>
  !a || !b ? !a && !b : JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));

const sameAsStored = (stored: El | undefined, el: El) =>
  !!stored && sameElement(stored, el) && (stored.index ?? null) === (el.index ?? null) && !!stored.isDeleted === !!el.isDeleted;

export const isEl = (value: unknown): value is El => {
  if (!value || typeof value !== "object") {
    return false;
  }
  const el = value as El;
  return (
    typeof el.id === "string" &&
    el.id.length > 0 &&
    el.id.length <= LIMITS.idLength &&
    typeof el.type === "string" &&
    Number.isInteger(el.version) &&
    Number.isInteger(el.versionNonce)
  );
};

/** the element after a change based on `base`: whole if nothing happened in between, else only the changed properties */
export const rebased = (stored: El | undefined, change: ElementChange): El => {
  const { el, base, fields } = change;
  // base null with fields: an element the tab made, sent again before the room's answer (only those fields)
  if (!stored || base === undefined || base === stored.version || !fields?.length) {
    return el;
  }
  const next: El = { ...stored };
  for (const field of fields) {
    if (field === "boundElements" && change.bound) {
      next.boundElements = applyBound(stored.boundElements, change.bound);
    } else if (field in el) {
      next[field] = el[field];
    } else {
      delete next[field];
    }
  }
  return next;
};

const fontId = (font: unknown) => (font && typeof font === "object" ? String((font as any).id ?? (font as any).family ?? "") : "");

/** fonts of both, by id: the incoming one wins */
const mergeFonts = (stored: unknown[] | undefined, incoming: unknown[]) => {
  const byId = new Map<string, unknown>();
  for (const font of [...(stored ?? []), ...incoming]) {
    const id = fontId(font);
    if (id) {
      byId.set(id, font);
    }
  }
  return [...byId.values()];
};

/** the scene settings with the incoming ones that differ (only the kept keys); null: none differs */
const mergedAppState = (stored: Doc["appState"], incoming: Doc["appState"]) => {
  if (!incoming || typeof incoming !== "object") {
    return null;
  }
  const appState: Record<string, unknown> = { ...stored };
  let changed = false;
  for (const [key, value] of Object.entries(incoming)) {
    if (APP_STATE_KEYS.has(key) && JSON.stringify(appState[key]) !== JSON.stringify(value)) {
      appState[key] = value;
      changed = true;
    }
  }
  return changed ? appState : null;
};

/** the doc fields a batch changes, merged with what the room has (comments and fonts by id, settings by key) */
export const mergeDoc = (stored: Doc, incoming: Doc | undefined): Doc => {
  const out: Doc = {};
  if (!incoming) {
    return out;
  }
  const appState = mergedAppState(stored.appState, incoming.appState);
  if (appState) {
    out.appState = appState;
  }
  if (Array.isArray(incoming.kurviqComments)) {
    const merged = mergeComments(stored.kurviqComments ?? [], incoming.kurviqComments) ?? [];
    if (JSON.stringify(merged) !== JSON.stringify(stored.kurviqComments ?? [])) {
      out.kurviqComments = merged;
    }
  }
  if (Array.isArray(incoming.kurviqFonts)) {
    const merged = mergeFonts(stored.kurviqFonts, incoming.kurviqFonts);
    if (JSON.stringify(merged) !== JSON.stringify(stored.kurviqFonts ?? [])) {
      out.kurviqFonts = merged;
    }
  }
  const json = JSON.stringify(out);
  if (json.length > LIMITS.docBytes) {
    throw new BatchRefused("The scene's settings, comments and fonts are too large");
  }
  if (unstorable(json)) {
    throw new BatchRefused("The scene's settings, comments or fonts hold characters that can't be stored");
  }
  return out;
};

const live = (elements: Map<string, El>, id: unknown) => {
  const el = typeof id === "string" ? elements.get(id) : undefined;
  return el && !el.isDeleted ? el : undefined;
};

/** an element whose references to missing elements are dropped (null: nothing to repair) */
export const repairedReferences = (el: El, elements: Map<string, El>): El | null => {
  let next: El | null = null;
  const edit = () => (next ??= { ...el });
  if (el.containerId && !live(elements, el.containerId)) {
    edit().containerId = null;
  }
  if (el.frameId && !live(elements, el.frameId)) {
    edit().frameId = null;
  }
  for (const key of ["startBinding", "endBinding"] as const) {
    const binding = el[key] as { elementId?: unknown } | null | undefined;
    if (binding && !live(elements, binding.elementId)) {
      edit()[key] = null;
    }
  }
  if (Array.isArray(el.boundElements)) {
    const kept = (el.boundElements as { id?: unknown }[]).filter((bound) => live(elements, bound?.id));
    if (kept.length !== el.boundElements.length) {
      edit().boundElements = kept.length ? kept : null;
    }
  }
  return next;
};

const INDEX_RE = /^[A-Za-z][0-9A-Za-z]{0,198}$/;
/** the length of a fractional index's integer part, by its head ("a0": 2, "b00": 3, "Zz": 2, "Yzz": 3) */
const integerLength = (head: number) => (head >= 97 ? head - 95 : 92 - head);
const SMALLEST_INTEGER = "A" + "0".repeat(26);

/**
 * A fractional index the generator takes (fractional-indexing's own rule):
 * base-62 digits, an integer part as long as its head says, no trailing 0 in
 * the fraction, not the smallest integer. Anything else is repaired, never
 * used as a boundary (it would make generateKeyBetween throw).
 */
export const validIndex = (index: unknown): index is string => {
  if (typeof index !== "string" || !INDEX_RE.test(index) || index === SMALLEST_INTEGER) {
    return false;
  }
  const length = integerLength(index.codePointAt(0)!); // the regex above: a non-empty ASCII string
  return index.length >= length && (index.length === length || !index.endsWith("0"));
};

/** indices already taken by other live elements */
const takenIndices = (elements: Map<string, El>, except: Set<string>) => {
  const taken = new Set<string>();
  for (const el of elements.values()) {
    if (!except.has(el.id) && validIndex(el.index)) {
      taken.add(el.index);
    }
  }
  return taken;
};

/** the last index of the scene (new elements without a usable index go on top) */
const topIndex = (elements: Map<string, El>) => {
  let top: string | null = null;
  for (const el of elements.values()) {
    if (validIndex(el.index) && (top === null || el.index > top)) {
      top = el.index;
    }
  }
  return top;
};

/** a change's bindings delta: added {id, type}, removed ids (or none) */
export const validBound = (bound: unknown) => {
  if (bound === undefined || bound === null) {
    return true;
  }
  const { add = [], remove = [] } = bound as { add?: unknown; remove?: unknown };
  return (
    Array.isArray(add) &&
    Array.isArray(remove) &&
    add.every((item) => !!item && typeof item === "object" && typeof (item as any).id === "string" && typeof (item as any).type === "string") &&
    remove.every((id) => typeof id === "string")
  );
};

/** each change rebased on the stored element and stamped; unchanged ones (a version stamp only) left out */
const reconciled = (state: SceneState, changes: ElementChange[], { now, stamp }: { now: number; stamp: () => number }) => {
  const next = new Map<string, El>();
  for (const change of changes) {
    if (!change || !isEl(change.el)) {
      throw new BatchRefused("An element is not valid (id, type, version)");
    }
    if (!validBound(change.bound)) {
      throw new BatchRefused(`Element ${change.el.id}: its bindings are not valid`);
    }
    if (changeBytes(change.el, change.bound) > LIMITS.elementBytes) {
      throw new BatchRefused(`Element ${change.el.id} is larger than 1 MB`);
    }
    if (unstorable(JSON.stringify(change.el)) || unstorable(JSON.stringify(change.bound ?? null))) {
      throw new BatchRefused(`Element ${change.el.id} holds characters that can't be stored (a NUL or half a character)`);
    }
    const stored = next.get(change.el.id) ?? state.elements.get(change.el.id);
    const result = rebased(stored, change);
    if (!sameAsStored(stored, result)) {
      next.set(result.id, { ...result, version: Math.max(stored?.version ?? 0, change.el.version) + 1, versionNonce: stamp(), updated: now });
    }
  }
  return next;
};

/** one element of the batch with its references and z-order repaired against the scene as it will be (null: fine as it is) */
const repairedElement = (el: El, after: Map<string, El>, taken: Set<string>, top: { index: string | null }) => {
  if (el.isDeleted) {
    return null;
  }
  let fixed = repairedReferences(el, after);
  const index = (fixed ?? el).index;
  if (!validIndex(index) || taken.has(index)) {
    top.index = generateKeyBetween(top.index, null);
    fixed = { ...(fixed ?? el), index: top.index };
  }
  return fixed;
};

/** the batch's elements repaired in place: references to missing elements dropped, clashing or missing indices replaced */
const repairBatch = (state: SceneState, next: Map<string, El>) => {
  // the scene as it will be: references and z-order are checked against it
  const after = new Map(state.elements);
  for (const [id, el] of next) {
    after.set(id, el);
  }
  const taken = takenIndices(after, new Set(next.keys()));
  // above every index of the scene as it will be (the batch's own included): a new one never clashes
  const top = { index: topIndex(after) };
  for (const [id, el] of next) {
    const fixed = repairedElement(el, after, taken, top);
    if (fixed) {
      next.set(id, fixed);
      after.set(id, fixed);
    }
    const final = next.get(id)!;
    if (validIndex(final.index)) {
      taken.add(final.index);
    }
  }
};

/**
 * Accept a batch into the scene: the stored elements (stamped) and doc
 * fields. Changes `state` only when accepted; throws BatchRefused otherwise.
 * `stamp` makes a fresh versionNonce (random in production, counted in tests).
 */
export const applyBatch = (state: SceneState, batch: Batch, { now, stamp }: { now: number; stamp: () => number }): Accepted => {
  const changes = batch.elements ?? [];
  if (!Array.isArray(changes)) {
    throw new BatchRefused("A change's elements must be a list");
  }
  const next = reconciled(state, changes, { now, stamp });
  const newCount = [...next.keys()].filter((id) => !state.elements.has(id)).length;
  if (state.elements.size + newCount > LIMITS.elementsPerScene) {
    throw new BatchRefused(`This scene is at its limit of ${LIMITS.elementsPerScene.toLocaleString("en")} elements: start a new scene for more`);
  }
  checkSceneBytes(state, next);
  const doc = mergeDoc(state.doc, batch.doc);

  repairBatch(state, next);

  const changed: Record<string, string[]> = {};
  for (const [id, el] of next) {
    const stored = state.elements.get(id);
    changed[id] = stored ? changedFields({ ...stored, version: -1 }, el).filter((field: string) => field !== "updated") : ["added"];
  }
  for (const [id, el] of next) {
    state.elements.set(id, el);
  }
  state.doc = { ...state.doc, ...doc };
  return { elements: [...next.values()], doc, changed };
};

/** the scene's elements as one list in z-order (the scene file's order) */
export const orderedElements = (elements: Iterable<El>) =>
  [...elements].sort((a, b) => {
    const [x, y] = [a.index ?? "", b.index ?? ""];
    if (x === y) {
      return a.id < b.id ? -1 : 1;
    }
    return x < y ? -1 : 1;
  });

/** an element's size as UTF-8 JSON, as stored and sent (cached: stored elements are never changed in place, a change is a new object) */
const sizes = new WeakMap<El, number>();
export const elementBytes = (el: El) => {
  let size = sizes.get(el);
  if (size === undefined) {
    size = Buffer.byteLength(JSON.stringify(el));
    sizes.set(el, size);
  }
  return size;
};

/** all elements of a scene, as UTF-8 JSON bytes */
export const sceneBytes = (elements: Map<string, El>) => {
  let total = 0;
  for (const el of elements.values()) {
    total += elementBytes(el);
  }
  return total;
};

/**
 * A change that makes the scene's elements larger than LIMITS.sceneBytes is
 * refused; one that makes it smaller (deleting, simplifying) always passes,
 * so a scene over the limit can be brought under it again.
 */
const checkSceneBytes = (state: SceneState, next: Map<string, El>) => {
  let growth = 0;
  for (const [id, el] of next) {
    const stored = state.elements.get(id);
    growth += elementBytes(el) - (stored ? elementBytes(stored) : 0);
  }
  if (growth > 0 && sceneBytes(state.elements) + growth > LIMITS.sceneBytes) {
    throw new BatchRefused(`This scene is at its size limit (${LIMITS.sceneBytes / 1_000_000} MB of drawing data, images not counted): remove elements or start a new scene`);
  }
};

/**
 * A whole scene (a save from the API: a merge, an offline catch-up, an
 * import) as one batch against the room's state: every element that differs,
 * elements it doesn't have any more as deleted, and the doc fields.
 */
export const batchOfScene = (state: SceneState, scene: { elements?: unknown[]; appState?: Record<string, unknown>; kurviqComments?: unknown[]; kurviqFonts?: unknown[] }, id: string): Batch => {
  const incoming = new Map<string, El>();
  for (const el of scene.elements ?? []) {
    // an element left out would be deleted: an invalid one refuses the save
    if (!isEl(el)) {
      throw new BatchRefused("An element is not valid (id, type, version)");
    }
    incoming.set(el.id, el);
  }
  const changes: ElementChange[] = [];
  for (const [elId, el] of incoming) {
    const stored = state.elements.get(elId);
    if (!sameAsStored(stored, el)) {
      changes.push({ el });
    }
  }
  for (const [elId, stored] of state.elements) {
    if (!incoming.has(elId) && !stored.isDeleted) {
      changes.push({ el: { ...stored, isDeleted: true } });
    }
  }
  const doc: Doc = {};
  if (scene.appState) {
    doc.appState = scene.appState;
  }
  doc.kurviqComments = Array.isArray(scene.kurviqComments) ? scene.kurviqComments : [];
  if (Array.isArray(scene.kurviqFonts)) {
    doc.kurviqFonts = scene.kurviqFonts;
  }
  return { id, elements: changes, doc };
};

/**
 * Whether a whole scene's drawing differs from the room's: its elements (any
 * that differ, or a stored one it doesn't have), the kept scene settings or
 * its fonts. Without elements, its elements count as unchanged. An element
 * that is not valid counts as a difference.
 */
export const drawingDiffers = (state: SceneState, scene: Parameters<typeof batchOfScene>[1]) => {
  if (mergedAppState(state.doc.appState, scene.appState)) {
    return true;
  }
  if (Array.isArray(scene.kurviqFonts) && JSON.stringify(mergeFonts(state.doc.kurviqFonts, scene.kurviqFonts)) !== JSON.stringify(state.doc.kurviqFonts ?? [])) {
    return true;
  }
  if (scene.elements === undefined) {
    return false;
  }
  try {
    return (batchOfScene(state, { elements: scene.elements }, "drawing").elements ?? []).length > 0;
  } catch {
    return true;
  }
};

/**
 * A deleted element as someone without the history sees it (Read-only,
 * Comment only): only what a tab needs to delete it in the right order,
 * never its content. `type` stays: the editor drops an element without one.
 */
export const tombstone = (el: El): El => ({ id: el.id, type: el.type, version: el.version, versionNonce: el.versionNonce, isDeleted: true, index: el.index ?? null, updated: el.updated });

/** elements as someone without the history gets them: deleted ones as tombstones */
export const withTombstones = (elements: El[]) => (elements.some((el) => el.isDeleted) ? elements.map((el) => (el.isDeleted ? tombstone(el) : el)) : elements);
