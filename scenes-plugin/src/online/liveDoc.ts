// The tab's side of a cloud scene's room (online/server/src/room), without
// sockets, timers or the editor: which local changes go to the room, and what
// the room's answers do to the canvas. ./cloudLive.ts runs it against the
// WebSocket and Excalidraw; the convergence fuzz test
// (../../test/cloudConvergence.test.ts) runs many of it against the room core.
//
// Three views of every element:
// - confirmed: the room's version, as last heard (init, applied);
// - known: the version this tab last synced (sent, or taken from the room).
//   A canvas element with another version stamp than its known one was
//   changed here since: it goes into the next batch;
// - touched: per element waiting for the room, the properties this tab
//   changed (sent or not). A change carries them with the version it was
//   based on, so the room applies only those on top of anything newer
//   (per-property rebase, room/core.ts).
//
// Tabs keep their unconfirmed changes on top of the confirmed state: a change
// from the room to an element this tab is still waiting for is taken for the
// properties this tab didn't touch, and the canvas keeps its own for the
// rest, until the room's answer to this tab's batch arrives.
//
// - Busy elements (being drawn, dragged, typed in: `busy`) keep what the
//   canvas has; a room change to them waits (`stale`) and is merged in when
//   the gesture ends (catchUp), never sent back as this tab's own.
// - Batches not confirmed when the connection ends (or the server couldn't
//   store one, or the tab reloads: they are kept with the scene) are named in
//   the next hello; the room says which of them it has (init `landed`).
//   Those count as confirmed: what they set is the room's now, and anything
//   newer from others wins. The rest never reached the room: collected again
//   from the canvas (requeue), so the new batch carries the latest values and
//   a batch that arrives late can never undo a later edit.

import { applyBound, boundDelta } from "../../../scenes-mcp/boundElements.mjs";
import { changedFields } from "../../../scenes-mcp/elementContent.mjs";
import { elementTooLarge, utf8Bytes } from "../../../scenes-mcp/elementSize.mjs";
import { mergeComments } from "../../../scenes-mcp/sceneComments.mjs";

export type LiveEl = {
  id: string;
  version: number;
  versionNonce: number;
  index?: string | null;
  isDeleted?: boolean;
  [key: string]: unknown;
};

/** one element of a batch, as the room reads it (room/core.ts ElementChange) */
export type LiveChange = {
  el: LiveEl;
  base: number | null;
  fields: string[] | null;
  bound?: { add: unknown[]; remove: string[] };
  /** this tab only (not sent): the properties edited here since its previous batch of the element */
  edited?: string[];
};

/** what this change edited here (older batches: its fields; a whole element: all) */
const editedOf = ({ el, fields, edited }: LiveChange) => (edited ?? fields ?? contentKeys(el)).filter((field) => field !== "id");

/** the scene's other content, flat: the kept appState keys, kurviqComments, kurviqFonts */
export type LiveDocFields = Record<string, unknown>;

/**
 * agent: an agent made it through this tab (the room stores it as an agent's
 * and shows the agent to the others). Not kept through `requeue`: what waits
 * is collected anew with the user's changes, and is sent as theirs (D58).
 */
export type LiveBatch = {
  id: string;
  elements: LiveChange[];
  doc?: LiveDocFields;
  agent?: true;
  /**
   * one bound group too large for one message (and nothing else): sent in
   * parts (messageParts) that the room stages and commits as one batch under
   * this id, or refuses whole (group commit, room/room.ts)
   */
  group?: true;
  /** when it was collected (ms): the room knows whether it has it for LANDED_KNOWN_MS */
  at?: number;
};

/**
 * A bound group the room refused for good (the scene's limit, a role): kept
 * here whole, never half sent and never taken back, with why, until one of
 * its elements changes on the canvas (then it is collected again, whole).
 * Kept with the scene's unanswered batches (it survives a reload).
 */
export type KeptGroup = { ids: string[]; versions: number[]; reason: string };

/** the ids an element refers to: its container, frame, arrow ends and bound elements */
const referencesOf = (el: LiveEl): unknown[] => [
  el.containerId,
  el.frameId,
  (el.startBinding as { elementId?: unknown } | null | undefined)?.elementId,
  (el.endBinding as { elementId?: unknown } | null | undefined)?.elementId,
  ...(Array.isArray(el.boundElements) ? el.boundElements.map((bound: { id?: unknown } | null) => bound?.id) : []),
];

/** the ids an element refers to, as strings */
const refIds = (el: LiveEl) => referencesOf(el).filter((ref): ref is string => typeof ref === "string" && ref !== el.id);

/** union-find over element ids (iterative: a frame with 20,000 children makes a long chain, no recursion depth limit) */
const unionFind = (ids: Iterable<string>) => {
  const parent = new Map([...ids].map((id) => [id, id]));
  const root = (id: string): string => {
    let top = id;
    while (parent.get(top) !== top) {
      top = parent.get(top)!;
    }
    for (let at = id; at !== top; ) {
      const up = parent.get(at)!;
      parent.set(at, top);
      at = up;
    }
    return top;
  };
  return { has: (id: string) => parent.has(id), root, join: (a: string, b: string) => parent.set(root(a), root(b)) };
};

/** changes by their root, in the order their first element came */
const byRoot = <T extends { el: LiveEl }>(changes: readonly T[], root: (id: string) => string) => {
  const groups = new Map<string, T[]>();
  for (const change of changes) {
    const key = root(change.el.id);
    const group = groups.get(key);
    if (group) {
      group.push(change);
    } else {
      groups.set(key, [change]);
    }
  }
  return groups;
};

/**
 * Changes in groups of elements that refer to each other (a container and
 * its text, an arrow and the shapes it binds, a frame and its children), in
 * the order their first element came.
 */
export const boundGroups = <T extends { el: LiveEl }>(changes: readonly T[]): T[][] => {
  const sets = unionFind(changes.map(({ el }) => el.id));
  for (const { el } of changes) {
    for (const ref of refIds(el)) {
      if (sets.has(ref)) {
        sets.join(ref, el.id);
      }
    }
  }
  return [...byRoot(changes, sets.root).values()];
};

/** the room's document fields (room/core.ts Doc) as flat fields and back */
export const DOC_LISTS = ["kurviqComments", "kurviqFonts"] as const;

export const flatDoc = (doc: { appState?: Record<string, unknown> } & Record<string, unknown> | undefined): LiveDocFields => {
  const out: LiveDocFields = { ...doc?.appState };
  for (const key of DOC_LISTS) {
    if (doc && key in doc) {
      out[key] = doc[key];
    }
  }
  return out;
};

export const roomDoc = (fields: LiveDocFields) => {
  const doc: { appState?: Record<string, unknown>; kurviqComments?: unknown; kurviqFonts?: unknown } = {};
  for (const [key, value] of Object.entries(fields)) {
    if ((DOC_LISTS as readonly string[]).includes(key)) {
      (doc as Record<string, unknown>)[key] = value;
    } else {
      doc.appState = { ...doc.appState, [key]: value };
    }
  }
  return doc;
};

/** the most elements one batch carries (the room takes 5,000) */
export const BATCH_ELEMENTS = 2_000;
/** the most bytes one batch carries (UTF-8, as on the wire; the server takes messages up to 4 MiB) */
export const BATCH_BYTES = 1_000_000;

/**
 * One message carries at most these (the room takes 5,000 elements a batch,
 * messages up to 4 MiB: the rest is room for the message's own fields). A
 * bound group up to them goes in one batch; a larger one is a batch of its
 * own sent in parts within them (messageParts), committed as one.
 */
export const GROUP_ELEMENTS = 5_000;
export const GROUP_BYTES = 3_500_000;

/** a preview (what is being drawn or dragged) carries at most this many elements and bytes: a light message, never one the server's limit closes the socket for */
export const PREVIEW_ELEMENTS = 200;
export const PREVIEW_BYTES = 1_000_000;

/** the elements a preview carries: the first that fit within PREVIEW_ELEMENTS and PREVIEW_BYTES (a larger one is left out: a preview is only for the moment) */
export const previewElements = (elements: readonly LiveEl[]) => {
  const out: LiveEl[] = [];
  let bytes = 0;
  for (const el of elements) {
    if (out.length >= PREVIEW_ELEMENTS) {
      break;
    }
    const size = utf8Bytes(JSON.stringify(el)) + 1;
    if (bytes + size <= PREVIEW_BYTES) {
      out.push(el);
      bytes += size;
    }
  }
  return out;
};

/** one change as the room reads it (`edited` stays here) */
export const wireChange = ({ el, base, fields, bound }: LiveChange) => ({ el, base, fields, ...(bound ? { bound } : {}) });

/** a change's bytes in the update message (with its comma) */
const wireBytes = (change: LiveChange) => utf8Bytes(JSON.stringify(wireChange(change))) + 1;

/** a doc's bytes in the update message */
export const docBytes = (doc: LiveDocFields) => utf8Bytes(JSON.stringify(roomDoc(doc)));

const fitsOneBatch = (count: number, bytes: number) => count <= GROUP_ELEMENTS && bytes <= GROUP_BYTES;

const bytesOf = (changes: readonly LiveChange[]) => changes.reduce((sum, change) => sum + wireBytes(change), 0);

type Packed = { batches: LiveBatch[]; bytes: number[] };

/**
 * Groups as batches: a group goes whole into one (a new one when it doesn't
 * fit the current within BATCH_ELEMENTS / BATCH_BYTES). A group larger than
 * one message takes is a batch of its own (`group`), never shared with
 * another group: the room commits or refuses all of it at once.
 */
const packBatches = (groups: readonly LiveChange[][], batchId: () => string): Packed => {
  const packed: Packed = { batches: [], bytes: [] };
  let current: LiveBatch | null = null;
  for (const group of groups) {
    const size = bytesOf(group);
    if (!fitsOneBatch(group.length, size)) {
      packed.batches.push({ id: batchId(), elements: group, group: true });
      packed.bytes.push(size);
      current = null;
      continue;
    }
    const count = current?.elements.length ?? 0;
    if (!current || (count && (count + group.length > BATCH_ELEMENTS || packed.bytes.at(-1)! + size > BATCH_BYTES))) {
      current = { id: batchId(), elements: [] };
      packed.batches.push(current);
      packed.bytes.push(0);
    }
    current.elements.push(...group);
    packed.bytes[packed.bytes.length - 1] += size;
  }
  return packed;
};

/** a group batch's changes as the messages that carry it, in order, each within GROUP_ELEMENTS and GROUP_BYTES */
export const messageParts = (changes: readonly LiveChange[]): LiveChange[][] => {
  const parts: LiveChange[][] = [];
  let part: LiveChange[] = [];
  let bytes = 0;
  for (const change of changes) {
    const size = wireBytes(change);
    if (part.length && (part.length >= GROUP_ELEMENTS || bytes + size > GROUP_BYTES)) {
      parts.push(part);
      part = [];
      bytes = 0;
    }
    part.push(change);
    bytes += size;
  }
  if (part.length) {
    parts.push(part);
  }
  return parts;
};

/**
 * The update messages a batch goes in (sent in this order, nothing in
 * between): one; a group's batch in parts (`part`: the group's id, its
 * number, how many) the room stages and commits as one batch under the
 * group's id (only the last part is answered, the others with "staged").
 * `changes`: the batch's changes as they leave now (LiveDoc.outgoing).
 */
export const updateMessages = (batch: LiveBatch, changes: readonly LiveChange[]) => {
  const agent = batch.agent ? { agent: true as const } : {};
  if (!batch.group) {
    return [{ t: "update", batch: { id: batch.id, elements: changes.map(wireChange), ...(batch.doc ? { doc: roomDoc(batch.doc) } : {}) }, ...agent }];
  }
  const parts = messageParts(changes);
  return parts.map((part, at) => ({ t: "update", batch: { id: `${batch.id}:${at + 1}`, elements: part.map(wireChange) }, part: { group: batch.id, n: at + 1, of: parts.length }, ...agent }));
};

const sameStamp = (a: LiveEl, b: LiveEl) => a.version === b.version && a.versionNonce === b.versionNonce;

/** the properties that differ (content, and the z-order) */
export const fieldsBetween = (a: LiveEl, b: LiveEl): string[] => {
  const fields = changedFields({ ...a, version: -1 }, { ...b, version: -2 }).filter((field: string) => field !== "updated");
  if ((a.index ?? null) !== (b.index ?? null)) {
    fields.push("index");
  }
  return fields;
};

/** one property's value the same in both (as JSON) */
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** an element's properties, without its version stamp */
const contentKeys = (el: LiveEl) => Object.keys(el).filter((key) => key !== "version" && key !== "versionNonce" && key !== "updated");

/**
 * The room's element with this tab's properties on top. `before`: the
 * version this tab's change started from; with it, `boundElements` is merged
 * (what this tab added and removed, on top of the room's list).
 */
export const overlay = (room: LiveEl, mine: LiveEl, fields: Iterable<string>, before?: LiveEl): LiveEl => {
  const next: LiveEl = { ...room };
  for (const field of fields) {
    if (field === "boundElements" && before) {
      next.boundElements = applyBound(room.boundElements, boundDelta(before.boundElements, mine.boundElements));
    } else if (field in mine) {
      next[field] = mine[field];
    } else {
      delete next[field];
    }
  }
  return next;
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const fontKey = (font: unknown) => {
  const id = font && typeof font === "object" ? (font as { id?: unknown }).id : undefined;
  return typeof id === "string" || typeof id === "number" ? String(id) : "";
};

const isList = (key: string) => (DOC_LISTS as readonly string[]).includes(key);
const emptyList = (value: unknown) => value === undefined || value === null || (Array.isArray(value) && value.length === 0);

/**
 * Two values of a doc field count as the same. A list the scene doesn't have
 * is an empty one (no comments). The room keeps every custom font a scene
 * ever used (merged by id), the tab lists those its elements use now: the
 * tab's fonts are the room's when the room has each of them.
 */
export const sameDocField = (key: string, mine: unknown, theirs: unknown) => {
  if (isList(key) && emptyList(mine) && emptyList(theirs)) {
    return true;
  }
  if (key !== "kurviqFonts" || !Array.isArray(mine)) {
    return same(mine, theirs);
  }
  const known = new Map((Array.isArray(theirs) ? theirs : []).map((font) => [fontKey(font), JSON.stringify(font)]));
  return mine.every((font) => known.get(fontKey(font)) === JSON.stringify(font));
};

type Touched = Set<string> | "all";

/**
 * Elements kept here are copies: the editor changes its elements in place
 * (Excalidraw's mutateElement), which must neither change what this tab
 * remembers nor what it sent.
 */
class Copies extends Map<string, LiveEl> {
  override set(id: string, el: LiveEl) {
    return super.set(id, { ...el });
  }
}

export type LiveDocOptions = {
  /** a fresh batch id */
  batchId: () => string;
  /** a fresh versionNonce (random in the app, counted in tests) */
  nonce: () => number;
  /** the time (ms; Date.now by default) */
  now?: () => number;
};

type Lookup = (id: string) => LiveEl | undefined;

export class LiveDoc {
  /** the room's seq this tab has everything of (null: nothing yet) */
  seq: number | null = null;
  /** elements the user is drawing, dragging or typing in now (set by the caller before each call) */
  busy: ReadonlySet<string> = new Set();
  private readonly confirmed = new Copies();
  private readonly known = new Copies();
  private readonly touched = new Map<string, Touched>();
  /** elements to send at the next collect even though their stamp is the known one (rebased here) */
  private readonly unsent = new Set<string>();
  /** of those, the properties changed here and in no batch yet (they stay this tab's when its earlier batch is answered) */
  private readonly unsentFields = new Map<string, Set<string>>();
  /** busy elements with a room change the canvas doesn't show yet */
  private readonly stale = new Set<string>();
  /** elements too large for the room: not sent (the scene stays unsaved, the session says why) */
  readonly tooLarge = new Set<string>();
  /** bound groups the room refused for good: kept here, not sent until one of their elements changes (KeptGroup) */
  readonly kept: KeptGroup[] = [];
  /** doc fields too large for one message: not sent */
  readonly tooLargeDoc = new Set<string>();
  /** elements held back for an image the server doesn't have (and what is bound to them): what refers to them waits too */
  private readonly imageHeld = new Set<string>();
  /** elements of batches restored after a reload: known here is the base, older than what was sent */
  private readonly restored = new Set<string>();
  /**
   * Batches restored from the browser (this tab before a reload, or a closed
   * tab): the canvas here may be another tab's copy, so what they didn't
   * get to the room is claimed only where the canvas still holds the values
   * they sent (requeue).
   */
  private readonly restoredBatches = new Set<string>();
  /** batches sent and not confirmed yet, oldest first */
  readonly inflight: LiveBatch[] = [];
  private confirmedDoc: LiveDocFields = {};
  private knownDoc: LiveDocFields = {};
  private local: LiveDocFields = {};

  constructor(private readonly options: LiveDocOptions) {}

  /**
   * Start from a version of the scene: `base` its elements (the room's
   * versions at `seq`), `doc` its other fields. Elements of the canvas that
   * differ from it are this tab's changes (made offline, before a reload).
   */
  start(seq: number | null, base: readonly LiveEl[], doc: LiveDocFields = {}) {
    this.seq = seq;
    this.confirmed.clear();
    this.known.clear();
    this.touched.clear();
    this.unsent.clear();
    this.unsentFields.clear();
    this.stale.clear();
    this.tooLarge.clear();
    this.kept.length = 0;
    this.tooLargeDoc.clear();
    this.imageHeld.clear();
    this.restored.clear();
    this.restoredBatches.clear();
    this.inflight.length = 0;
    for (const el of base) {
      this.confirmed.set(el.id, el);
      this.known.set(el.id, el);
    }
    this.confirmedDoc = { ...doc };
    this.knownDoc = { ...doc };
    this.local = { ...doc };
  }

  confirmedOf(id: string) {
    const el = this.confirmed.get(id);
    return el && { ...el };
  }

  /**
   * An element as this tab's content: a busy one with a room change waiting
   * (stale) is the room's version with what the user changed on top (what
   * catchUp will show), so a copy saved now (the browser's, the controller's)
   * matches the seq this tab has.
   */
  ownView<T extends LiveEl>(el: T): T {
    const room = this.confirmed.get(el.id);
    const known = this.known.get(el.id);
    if (!this.stale.has(el.id) || !room) {
      return el;
    }
    // as take() would merge it: this tab's unconfirmed properties and what changed since on top
    const touched = this.touched.get(el.id);
    if (touched === "all" || !known) {
      return el;
    }
    const mine = new Set([...(touched ?? []), ...(this.unsentFields.get(el.id) ?? []), ...fieldsBetween(known, el)]);
    return { ...overlay(room, el, mine, known), version: el.version, versionNonce: el.versionNonce } as T;
  }

  /** the room's doc fields, as last heard */
  confirmedFields() {
    return { ...this.confirmedDoc };
  }

  /** an element shown here that is not this tab's change (someone's preview): never sent */
  shown(el: LiveEl) {
    this.known.set(el.id, el);
  }

  /** a shown element that is gone again (a preview that ended without a change) */
  forget(id: string) {
    const room = this.confirmed.get(id);
    if (room) {
      this.known.set(id, room);
    } else {
      this.known.delete(id);
    }
  }

  /**
   * The room has a batch of this tab with the element: this tab's properties
   * on it are now only those of its later batches and what is not sent yet
   * (a create's "all" ends here: the room's newer changes show).
   */
  private afterOwn(id: string) {
    const still = new Set(this.unsentFields.get(id) ?? []);
    let waiting = false;
    for (const batch of this.inflight) {
      for (const change of batch.elements) {
        if (change.el.id === id) {
          waiting = true;
          editedOf(change).forEach((field) => still.add(field));
        }
      }
    }
    if (waiting || still.size) {
      this.touched.set(id, still);
    } else {
      this.touched.delete(id);
    }
  }

  private inflightHas(id: string) {
    return this.inflight.some((batch) => batch.elements.some((change) => change.el.id === id));
  }

  private dirty(el: LiveEl | undefined) {
    if (!el) {
      return false;
    }
    const known = this.known.get(el.id);
    return !known || !sameStamp(known, el) || this.unsent.has(el.id);
  }

  /** this tab still waits for the room on this element (a batch on its way, a change not sent yet, a gesture) */
  pendingOn(id: string, canvas: Lookup) {
    return this.inflightHas(id) || this.dirty(canvas(id)) || this.busy.has(id) || this.stale.has(id);
  }

  /** canvas elements changed here and not sent yet (previews during a gesture); marks nothing */
  unsentOf(canvas: readonly LiveEl[]) {
    return canvas.filter((el) => this.dirty(el));
  }

  /** nothing of this tab is waiting: the canvas is the room's state */
  settled(canvas: readonly LiveEl[]) {
    return !this.inflight.length && !this.stale.size && !this.kept.length && !canvas.some((el) => this.dirty(el)) && this.docPending().length === 0;
  }

  /** the properties this tab changed on an element (all: a new one) */
  private touch(el: LiveEl) {
    const known = this.known.get(el.id);
    const before = this.touched.get(el.id);
    if (!known || before === "all") {
      this.touched.set(el.id, "all");
      return "all" as const;
    }
    const fields = new Set(before ?? []);
    for (const field of fieldsBetween(known, el)) {
      fields.add(field);
    }
    this.touched.set(el.id, fields);
    return fields;
  }

  /** the scene's other fields as the tab has them now (before receive / acked / settled) */
  localDoc(doc: LiveDocFields) {
    this.local = { ...doc };
  }

  private docSent(key: string) {
    return this.inflight.some((batch) => batch.doc && key in batch.doc);
  }

  /** doc fields changed here and not confirmed */
  private docPending() {
    return Object.keys(this.local).filter((key) => !sameDocField(key, this.local[key], this.knownDoc[key]) || this.docSent(key));
  }

  /** one element for the next batch (its fields against the room's version it is based on) */
  private change(el: LiveEl): LiveChange {
    const sent = this.known.get(el.id);
    const sinceSent = sent ? fieldsBetween(sent, el) : [];
    const edited = sent ? [...new Set([...sinceSent, ...(this.unsentFields.get(el.id) ?? [])])] : contentKeys(el);
    let touched = this.touch(el);
    this.known.set(el.id, el);
    this.unsent.delete(el.id);
    this.unsentFields.delete(el.id);
    const confirmed = this.confirmed.get(el.id);
    if (touched === "all" && confirmed) {
      // made here and known to the room since (an earlier batch of it landed): what differs from the
      // room's version, and what changed since the last batch (which may still be on its way)
      touched = new Set([...fieldsBetween(confirmed, el), ...sinceSent]);
      this.touched.set(el.id, touched);
    }
    // every change names its properties: a new element all of them the first time, then what changed
    // since its last batch (base null: the room takes only those if it has the element by then)
    let fields: string[];
    if (touched !== "all") {
      fields = [...touched];
    } else {
      fields = sent ? sinceSent : contentKeys(el);
    }
    // a new stamp without a change goes with the id as its only field: the room
    // keeps its element, and its answer gives the canvas the room's stamp back
    const change: LiveChange = { el: { ...el }, base: confirmed?.version ?? null, fields: fields.length === 0 ? ["id"] : fields, edited };
    if (confirmed && fields.includes("boundElements")) {
      change.bound = boundDelta(confirmed.boundElements, el.boundElements);
    }
    return change;
  }

  /**
   * This tab's changes since the last call, as batches to send (empty: none).
   * `doc`: the scene's other fields as the tab has them now. Busy elements
   * wait for the end of their gesture; call catchUp first.
   */
  collect(canvas: readonly LiveEl[], doc: LiveDocFields = {}): LiveBatch[] {
    this.local = { ...doc };
    const kept = this.keptIds(canvas);
    const ready = canvas.filter((el) => this.dirty(el) && !this.busy.has(el.id) && !this.stale.has(el.id) && !kept.has(el.id));
    const groups: LiveChange[][] = [];
    // an element too large for the room holds its whole bound group (a container sent without its text would lose it)
    for (const group of boundGroups(ready.map((el) => ({ el })))) {
      if (this.allFit(group)) {
        groups.push(group.map(({ el }) => this.change(el)));
      }
    }
    const batches = this.split(groups, this.docChanges(doc));
    const at = (this.options.now ?? Date.now)();
    for (const batch of batches) {
      batch.at = at;
    }
    this.inflight.push(...batches);
    return batches;
  }

  /** the elements of kept groups none of whose elements changed since (a changed one's group is collected again, whole) */
  private keptIds(canvas: readonly LiveEl[]) {
    const versions = new Map(canvas.map((el) => [el.id, el.version]));
    const ids = new Set<string>();
    // from the end: a changed group leaves the list without moving the ones still to look at
    for (let at = this.kept.length - 1; at >= 0; at--) {
      const group = this.kept[at];
      if (group.ids.every((id, i) => versions.get(id) === group.versions[i])) {
        group.ids.forEach((id) => ids.add(id));
      } else {
        this.kept.splice(at, 1);
      }
    }
    return ids;
  }

  /** every element of a group small enough for the room (each checked: `tooLarge` names all that aren't) */
  private allFit(group: ReadonlyArray<{ el: LiveEl }>) {
    let fit = true;
    for (const { el } of group) {
      fit = this.fits(el) && fit;
    }
    return fit;
  }

  /** batches waiting for the room that were collected before `since` (ms): whether the room has them can't be told any more */
  sentBefore(since: number) {
    return this.inflight.filter((batch) => batch.at !== undefined && batch.at < since);
  }

  /** the doc fields changed since sent (known from now on); all of them kept here when they don't fit one message (`tooLargeDoc`) */
  private docChanges(doc: LiveDocFields): LiveDocFields {
    const changed: LiveDocFields = {};
    for (const [key, value] of Object.entries(doc)) {
      if (!sameDocField(key, value, this.knownDoc[key])) {
        changed[key] = value;
      }
    }
    this.tooLargeDoc.clear();
    if (docBytes(changed) > GROUP_BYTES) {
      Object.keys(changed).forEach((key) => this.tooLargeDoc.add(key));
      return {};
    }
    Object.assign(this.knownDoc, changed);
    return changed;
  }

  /** small enough for the room (else kept here, in `tooLarge`): the room's own rule, the bindings it would carry included */
  private fits(el: LiveEl) {
    const confirmed = this.confirmed.get(el.id);
    const bound = confirmed && !sameValue(confirmed.boundElements, el.boundElements) ? boundDelta(confirmed.boundElements, el.boundElements) : undefined;
    if (elementTooLarge(el, bound)) {
      this.tooLarge.add(el.id);
      return false;
    }
    this.tooLarge.delete(el.id);
    return true;
  }

  /**
   * Groups as batches of at most BATCH_ELEMENTS elements and BATCH_BYTES
   * bytes (a group larger than one message: a batch of its own, sent in
   * parts); the doc goes with the first (in a batch of its own when they
   * don't fit one message together, or the first is a group's). Elements
   * bound to each other go in one batch (boundGroups): the room drops a
   * reference to an element it doesn't have, so a container split from its
   * text would lose it.
   */
  private split(groups: readonly LiveChange[][], doc: LiveDocFields): LiveBatch[] {
    const { batches, bytes } = packBatches(groups, this.options.batchId);
    if (Object.keys(doc).length > 0) {
      if (batches.length && !batches[0].group && bytes[0] + docBytes(doc) <= GROUP_BYTES) {
        batches[0].doc = doc;
      } else {
        batches.unshift({ id: this.options.batchId(), elements: [], doc });
      }
    }
    return batches;
  }

  /** a collected change that is not sent after all: this tab's again (unsent), collected anew later */
  private release(change: LiveChange) {
    this.unsent.add(change.el.id);
    this.unsentFields.set(change.el.id, new Set([...(this.unsentFields.get(change.el.id) ?? []), ...editedOf(change)]));
  }

  /**
   * Changes taken out of a batch before it left (their image isn't on the
   * server): this tab's again, collected anew later. False: nothing of the
   * batch is left to send (it is no longer waited for).
   */
  holdBack(batch: LiveBatch, ids: ReadonlySet<string>) {
    for (const change of batch.elements.filter(({ el }) => ids.has(el.id))) {
      this.release(change);
    }
    batch.elements = batch.elements.filter(({ el }) => !ids.has(el.id));
    if (batch.elements.length || batch.doc) {
      return true;
    }
    this.inflight.splice(0, this.inflight.length, ...this.inflight.filter((sent) => sent !== batch));
    return false;
  }

  /**
   * A batch about to leave whose images the server doesn't have (`missing`):
   * the elements showing them wait here, with their whole bound group (an
   * arrow bound to the image would lose its binding without it), and so does
   * a later batch's element that refers to one still waiting. What leaves is
   * no longer waiting. False: nothing of the batch is left to send.
   */
  holdBackImages(batch: LiveBatch, missing: (el: LiveEl) => boolean) {
    const here = new Set(batch.elements.map(({ el }) => el.id));
    // (one held earlier that goes with this batch is no reason to wait: they go together)
    const waits = (el: LiveEl) => missing(el) || refIds(el).some((ref) => this.imageHeld.has(ref) && !here.has(ref));
    const ids = new Set<string>();
    for (const group of boundGroups(batch.elements)) {
      if (group.some(({ el }) => waits(el))) {
        group.forEach(({ el }) => ids.add(el.id));
      }
    }
    ids.forEach((id) => this.imageHeld.add(id));
    for (const { el } of batch.elements) {
      if (!ids.has(el.id)) {
        this.imageHeld.delete(el.id);
      }
    }
    return ids.size ? this.holdBack(batch, ids) : true;
  }

  /**
   * A batch's changes as they leave now: a property it carries only because
   * an earlier batch of this tab had it, which the room has confirmed since,
   * is not sent again (someone may have changed it over that batch meanwhile).
   */
  outgoing(batch: LiveBatch): LiveChange[] {
    const at = this.inflight.indexOf(batch);
    const earlier = at < 0 ? this.inflight : this.inflight.slice(0, at);
    return batch.elements.map((change) => {
      if (change.base === null || !change.edited || !change.fields) {
        return change; // a new element, or restored (what it edited is unknown): as it is
      }
      const mine = new Set(editedOf(change));
      for (const prev of earlier) {
        prev.elements.filter((other) => other.el.id === change.el.id).forEach((other) => editedOf(other).forEach((field) => mine.add(field)));
      }
      const fields = change.fields.filter((field) => mine.has(field));
      return fields.length === change.fields.length ? change : { ...change, fields: fields.length ? fields : ["id"] };
    });
  }

  /** the ids of the batches not confirmed yet, oldest first (named in the hello) */
  pendingIds() {
    return this.inflight.map((batch) => batch.id);
  }

  /**
   * Batches not confirmed before a reload (kept with the scene): waiting
   * again, after start(). Which of them the room has is asked in the hello.
   * `kept`: groups the room refused, kept here as before the reload.
   */
  restore(batches: readonly LiveBatch[], kept: readonly KeptGroup[] = []) {
    this.kept.push(...kept.map((group) => ({ ...group })));
    for (const batch of batches) {
      this.inflight.push(batch);
      this.restoredBatches.add(batch.id);
      for (const change of batch.elements) {
        this.restored.add(change.el.id);
        const before = this.touched.get(change.el.id);
        this.touched.set(change.el.id, before === "all" ? "all" : new Set([...(before ?? []), ...editedOf(change)]));
      }
    }
  }

  /**
   * The room has these batches (init `landed`): confirmed. What they set is
   * the room's now (the canvas keeps only what changed since); the ids of
   * their elements, for receive(). A restored batch's value the canvas
   * doesn't hold (`canvas`: it shows another version) is no change of this
   * tab's against it.
   */
  landed(ids: readonly string[], canvas: Lookup = () => undefined): Set<string> {
    const done = new Set(ids);
    const own = new Set<string>();
    for (const batch of this.inflight.filter((sent) => done.has(sent.id))) {
      for (const change of batch.elements) {
        own.add(change.el.id);
        if (this.restored.has(change.el.id)) {
          this.knowSent(change, canvas(change.el.id));
        }
      }
      for (const [key, value] of Object.entries(batch.doc ?? {})) {
        if (!this.restoredBatches.has(batch.id) || sameDocField(key, this.local[key], value)) {
          this.knownDoc[key] = value;
        }
      }
    }
    this.inflight.splice(0, this.inflight.length, ...this.inflight.filter((sent) => !done.has(sent.id)));
    this.restored.clear();
    return own;
  }

  /** a landed change of a restored batch as known: the base with its values (those the canvas holds), under the base's stamp */
  private knowSent({ el, fields }: LiveChange, mine: LiveEl | undefined) {
    const known = this.known.get(el.id);
    if (!known) {
      this.known.set(el.id, el);
    } else {
      const sent = fields && !fields.includes("id") ? fields : fieldsBetween(known, el);
      const held = mine ? sent.filter((field) => sameValue(mine[field], el[field])) : sent;
      this.known.set(el.id, { ...overlay(known, el, held), version: known.version, versionNonce: known.versionNonce });
    }
  }

  /**
   * What was sent and not confirmed is this tab's change again, to collect
   * anew from the canvas (after a reconnect, or a batch the server could not
   * store): the next batch carries the latest values, against the room's
   * latest version.
   */
  requeue(canvas: Lookup = () => undefined) {
    // only what these batches edited here is this tab's (what they carried on top of the room's
    // version was sent before, by batches the room confirmed)
    const edited = new Map<string, Set<string>>();
    const restoredIds = new Set<string>();
    for (const batch of this.inflight) {
      const restored = this.restoredBatches.has(batch.id);
      for (const change of batch.elements) {
        const id = change.el.id;
        this.unsent.add(id);
        edited.set(id, new Set([...(edited.get(id) ?? []), ...this.claimed(change, restored, canvas)]));
        if (restored) {
          restoredIds.add(id);
        }
      }
      for (const key of Object.keys(batch.doc ?? {})) {
        if (!restored || sameDocField(key, this.local[key], batch.doc![key])) {
          delete this.knownDoc[key];
        }
      }
    }
    for (const [id, fields] of edited) {
      const pending = new Set([...(this.unsentFields.get(id) ?? []), ...fields]);
      this.unsentFields.set(id, pending);
      if (restoredIds.has(id) || this.touched.get(id) !== "all" || this.confirmed.has(id)) {
        this.touched.set(id, pending);
      }
    }
    this.inflight.length = 0;
    this.restoredBatches.clear();
  }

  /**
   * The properties an unconfirmed change claims for this tab. A batch this
   * tab sent: all it edited (the canvas has them or newer). A restored one:
   * only those the canvas still holds as sent (the canvas may be another
   * tab's copy: its values are not this batch's edits).
   */
  private claimed(change: LiveChange, restored: boolean, canvas: Lookup) {
    const edited = editedOf(change);
    if (!restored) {
      return edited;
    }
    const mine = canvas(change.el.id);
    return mine ? edited.filter((field) => sameValue(mine[field], change.el[field])) : [];
  }

  /** an element the room sent, against what the canvas has: what the canvas shows now (null: leave it) */
  private take(room: LiveEl, prev: LiveEl | undefined, canvas: Lookup, ownBatch: ReadonlySet<string>): LiveEl | null {
    const waiting = this.inflightHas(room.id);
    if (ownBatch.has(room.id)) {
      // the room has what this tab sent: only the changes made since stay on top
      this.afterOwn(room.id);
    }
    const mine = canvas(room.id);
    if (this.busy.has(room.id) && mine) {
      this.stale.add(room.id); // merged in when the gesture ends (catchUp)
      return null;
    }
    // (busy but not on the canvas: taken away under the gesture, e.g. someone's unsent element of a held copy; nothing to merge)
    const dirty = this.dirty(mine);
    if (!mine || (!waiting && !dirty)) {
      return this.takeRoom(room);
    }
    return this.takeOnMine(room, prev, mine, dirty, waiting);
  }

  /** the room's version of an element this tab has changes on (waiting or not sent yet): its properties on top */
  private takeOnMine(room: LiveEl, prev: LiveEl | undefined, mine: LiveEl, dirty: boolean, waiting: boolean): LiveEl {
    const known = this.known.get(room.id);
    let fields: Touched = this.touched.get(room.id) ?? new Set<string>();
    if (dirty) {
      const since = known ? fieldsBetween(known, mine) : Object.keys(mine);
      const pending = new Set([...(this.unsentFields.get(room.id) ?? []), ...since]);
      this.unsentFields.set(room.id, pending);
      if (fields !== "all") {
        fields = new Set([...fields, ...pending]);
      }
    }
    if (fields !== "all" && prev === undefined && !known) {
      fields = "all";
    }
    if (fields !== "all" && !fields.size && !waiting) {
      return this.takeRoom(room); // nothing of this tab's on it (a new stamp only)
    }
    const merged = fields === "all" ? { ...mine } : overlay(room, mine, fields, prev ?? known);
    merged.version = Math.max(mine.version, room.version) + 1;
    merged.versionNonce = this.options.nonce();
    this.touched.set(room.id, fields);
    this.known.set(room.id, merged);
    if (dirty) {
      this.unsent.add(room.id);
    }
    return merged;
  }

  /** the canvas takes the room's version: nothing of this tab's waits on it */
  private takeRoom(room: LiveEl) {
    this.known.set(room.id, room);
    this.touched.delete(room.id);
    this.unsent.delete(room.id);
    this.unsentFields.delete(room.id);
    return room;
  }

  /**
   * Gestures that ended: the room's changes to their elements that waited,
   * merged with what the user did meanwhile. What the canvas shows now.
   */
  catchUp(canvas: Lookup): LiveEl[] {
    const shown: LiveEl[] = [];
    for (const id of this.stale) { // (deleting the visited one while iterating a Set is safe)
      if (this.busy.has(id)) {
        continue;
      }
      this.stale.delete(id);
      const room = this.confirmed.get(id);
      const next = room && this.take({ ...room }, undefined, canvas, new Set());
      if (next) {
        shown.push(next);
      }
    }
    return shown;
  }

  /**
   * Elements and doc fields from the room (init, applied). `batch`: the id of
   * this tab's batch the room answers with them. Returns what the canvas
   * must show now (elements to replace or add, doc fields to set).
   */
  receive(
    seq: number,
    elements: readonly LiveEl[],
    doc: LiveDocFields | undefined,
    canvas: Lookup,
    batch: string | null = null,
    landed: Iterable<string> = [],
  ): { elements: LiveEl[]; doc: LiveDocFields } {
    const own = new Set<string>(landed);
    const at = batch ? this.inflight.findIndex((sent) => sent.id === batch) : -1;
    if (at >= 0) {
      const [done] = this.inflight.splice(at, 1);
      done.elements.forEach((change) => own.add(change.el.id));
    }
    this.seq = this.seq === null ? seq : Math.max(this.seq, seq);
    const shown: LiveEl[] = [];
    for (const el of elements) {
      const prev = this.confirmed.get(el.id);
      this.confirmed.set(el.id, el);
      const next = this.take(el, prev, canvas, own);
      if (next) {
        shown.push(next);
      }
    }
    // own elements the room had nothing to change on: back to the room's version
    shown.push(...this.settleIds([...own].filter((id) => !elements.some((el) => el.id === id)), canvas));
    return { elements: shown, doc: this.receiveDoc(doc ?? {}) };
  }

  private receiveDoc(doc: LiveDocFields) {
    const shown: LiveDocFields = {};
    const pending = new Set(this.docPending());
    for (const [key, value] of Object.entries(doc)) {
      this.confirmedDoc[key] = value;
      if (!pending.has(key)) {
        this.knownDoc[key] = value;
        if (!sameDocField(key, this.local[key], value)) {
          this.local[key] = value;
          shown[key] = value;
        }
      }
    }
    return shown;
  }

  /** elements no longer waiting for anything: the canvas takes the room's version */
  private settleIds(ids: string[], canvas: Lookup) {
    const shown: LiveEl[] = [];
    for (const id of ids) {
      const room = this.confirmed.get(id);
      if (!room) {
        continue;
      }
      if (this.inflightHas(id)) {
        this.afterOwn(id);
        continue;
      }
      const mine = canvas(id);
      if (this.busy.has(id)) {
        // the room has what this tab sent; the gesture's changes are merged when it ends
        this.touched.delete(id);
        this.stale.add(id);
      } else if (mine && this.dirty(mine)) {
        // changed again since it was sent: only what differs from the room is this tab's now
        this.touched.set(id, new Set(fieldsBetween(room, mine)));
      } else {
        this.touched.delete(id);
        this.unsent.delete(id);
        this.unsentFields.delete(id);
        this.known.set(id, room);
        if (!mine || !sameStamp(room, mine)) {
          shown.push({ ...room });
        }
      }
    }
    return shown;
  }

  /**
   * The room confirmed a batch without an "applied" for it (it had it
   * already, or nothing in it changed anything): what the canvas shows now.
   */
  acked(batch: string, canvas: Lookup): { elements: LiveEl[]; doc: LiveDocFields } {
    const at = this.inflight.findIndex((sent) => sent.id === batch);
    if (at < 0) {
      return { elements: [], doc: {} };
    }
    const [done] = this.inflight.splice(at, 1);
    const pending = new Set(this.docPending());
    const doc: LiveDocFields = {};
    for (const key of Object.keys(done.doc ?? {})) {
      if (!pending.has(key)) {
        // nothing newer from the room: it has what was sent (or the same, as it keeps it)
        this.confirmedDoc[key] = key in this.confirmedDoc ? this.confirmedDoc[key] : done.doc![key];
        this.knownDoc[key] = this.confirmedDoc[key];
        if (!sameDocField(key, this.local[key], this.confirmedDoc[key])) {
          this.local[key] = this.confirmedDoc[key];
          doc[key] = this.confirmedDoc[key];
        }
      }
    }
    return { elements: this.settleIds(done.elements.map((change) => change.el.id), canvas), doc };
  }

  /**
   * The room refused a batch for good (role, size): its changes are taken
   * back, the canvas shows the room's version again (new elements: deleted).
   * A group's batch (sent in parts, refused whole) is kept instead: its
   * elements stay on the canvas, unsent, with `reason` (`kept`).
   */
  refused(batch: string, canvas: Lookup, reason = ""): { elements: LiveEl[]; doc: LiveDocFields; kept: boolean } {
    const at = this.inflight.findIndex((sent) => sent.id === batch);
    if (at < 0) {
      return { elements: [], doc: {}, kept: false };
    }
    const [done] = this.inflight.splice(at, 1);
    if (done.group) {
      done.elements.forEach((change) => this.release(change));
      const ids = done.elements.map(({ el }) => el.id);
      this.kept.push({ ids, versions: ids.map((id, i) => canvas(id)?.version ?? done.elements[i].el.version), reason });
      return { elements: [], doc: {}, kept: true };
    }
    const doc: LiveDocFields = {};
    for (const key of Object.keys(done.doc ?? {})) {
      this.knownDoc[key] = this.confirmedDoc[key];
      this.local[key] = this.confirmedDoc[key];
      doc[key] = this.confirmedDoc[key];
    }
    const shown: LiveEl[] = [];
    for (const { el } of done.elements) {
      if (this.inflightHas(el.id)) {
        continue;
      }
      this.touched.delete(el.id);
      this.unsent.delete(el.id);
      this.unsentFields.delete(el.id);
      const room = this.confirmed.get(el.id);
      const mine = canvas(el.id) ?? el;
      const back = room ? { ...room } : { ...mine, isDeleted: true, version: mine.version + 1, versionNonce: this.options.nonce() };
      this.known.set(el.id, back);
      shown.push(back);
    }
    return { elements: shown, doc, kept: false };
  }
}

/**
 * The browser's copy of a scene (its one saved canvas) holds whatever the tab
 * that wrote it last had, unsent work included. A tab that opened with
 * another open tab's copy does not make that work its own (the writer sends
 * it itself; sent twice, an older value could come back over a newer one):
 * the canvas takes the room's version (`base`) of everything the copy
 * differed in, keeping only what was changed here since it was loaded
 * (`loaded`). Elements the copy had that the base lacks are someone's unsent
 * new elements: removed here. (This tab's own kept batches claim only what
 * the canvas then holds, see LiveDoc.requeue.) Returns the elements to put on the
 * canvas, the ids to remove and the doc fields to set.
 */
export const foreignCopyFix = (
  canvas: readonly LiveEl[],
  loaded: ReadonlyMap<string, LiveEl>,
  base: { elements: readonly LiveEl[]; doc: LiveDocFields },
  docs: { now: LiveDocFields; loaded: LiveDocFields },
) => {
  const room = new Map(base.elements.map((el) => [el.id, el]));
  const next = new Map<string, LiveEl>();
  const remove: string[] = [];
  const shown = new Set<string>();
  for (const el of canvas) {
    shown.add(el.id);
    const was = loaded.get(el.id);
    if (!was) {
      continue; // made here since the copy was loaded: this tab's
    }
    const theirs = room.get(el.id);
    if (!theirs) {
      remove.push(el.id);
      continue;
    }
    // changed here since the copy was loaded: this tab's, on top
    const mine = fieldsBetween(was, el);
    next.set(el.id, mine.length ? { ...overlay(theirs, el, mine), version: el.version, versionNonce: el.versionNonce } : theirs);
  }
  for (const el of room.values()) {
    if (!shown.has(el.id)) {
      next.set(el.id, el);
    }
  }
  const doc: LiveDocFields = {};
  for (const [key, value] of Object.entries(docs.now)) {
    if (key in base.doc && sameDocField(key, value, docs.loaded[key])) {
      doc[key] = base.doc[key];
    }
  }
  return { elements: [...next.values()], remove, doc };
};

/**
 * What a tab changed since its canvas was loaded from another tab's copy
 * (kept in the browser while it holds that copy, so nothing exists only in
 * memory): per element the properties changed here (fields null: an element
 * made here), and the doc fields changed here.
 */
export type HeldEdits = {
  writer: string;
  at: number;
  /** the cloud scene (UUID) they were made on: put only onto that scene, never onto another with its name */
  sceneId?: string;
  /** before: the bindings the element had when loaded (changed ones: added and removed against those, others' stay) */
  elements: Array<{ el: LiveEl; fields: string[] | null; before?: { boundElements: unknown } }>;
  doc: LiveDocFields;
};

export const heldEdits = (
  canvas: readonly LiveEl[],
  loaded: ReadonlyMap<string, LiveEl>,
  docs: { now: LiveDocFields; loaded: LiveDocFields },
): Pick<HeldEdits, "elements" | "doc"> => {
  const elements: HeldEdits["elements"] = [];
  for (const el of canvas) {
    const was = loaded.get(el.id);
    const fields = was ? fieldsBetween(was, el) : null;
    if (!was || fields!.length) {
      const bound = was && fields?.includes("boundElements") ? { before: { boundElements: was.boundElements ?? null } } : {};
      elements.push({ el: { ...el }, fields, ...bound });
    }
  }
  const doc: LiveDocFields = {};
  for (const [key, value] of Object.entries(docs.now)) {
    if (!sameDocField(key, value, docs.loaded[key])) {
      doc[key] = value;
    }
  }
  return { elements, doc };
};

const isHeldEdits = (value: unknown): value is HeldEdits =>
  !!value && typeof value === "object" && Array.isArray((value as HeldEdits).elements) && typeof (value as HeldEdits).at === "number";

/** kept edits with more than comments: elements, settings or fonts (a commenter's save would take only the comments) */
export const heldDraws = (held: unknown) =>
  isHeldEdits(held) && (held.elements.length > 0 || Object.keys(held.doc ?? {}).some((key) => key !== "kurviqComments"));

/**
 * Kept doc fields onto the scene's (`doc`): the settings as kept, the
 * comments and fonts added to the scene's (each by id; of a comment its
 * newest version), so nobody's comment made since is lost.
 */
export const withHeldDoc = (doc: LiveDocFields, held: LiveDocFields): LiveDocFields => {
  const out: LiveDocFields = { ...held };
  if (Array.isArray(held.kurviqComments)) {
    out.kurviqComments = mergeComments(Array.isArray(doc.kurviqComments) ? doc.kurviqComments : [], held.kurviqComments) ?? [];
  }
  if (Array.isArray(held.kurviqFonts)) {
    const fonts = [...(Array.isArray(doc.kurviqFonts) ? doc.kurviqFonts : []), ...held.kurviqFonts];
    out.kurviqFonts = [...new Map(fonts.map((font) => [fontKey(font), font])).values()];
  }
  return out;
};

/**
 * Kept edits put on a canvas: their properties on top of what it shows. An
 * element they only changed that the canvas doesn't have (someone's unsent
 * new element, gone here) stays gone. The elements to put and the doc fields
 * (withHeldDoc onto `doc`, the scene's as it is now).
 */
export const applyHeld = (canvas: (id: string) => LiveEl | undefined, held: unknown, doc: LiveDocFields = {}): { elements: LiveEl[]; doc: LiveDocFields } => {
  if (!isHeldEdits(held)) {
    return { elements: [], doc: {} };
  }
  const elements: LiveEl[] = [];
  for (const { el, fields, before } of held.elements) {
    const current = canvas(el.id);
    if (!current) {
      if (fields === null) {
        elements.push(el);
      }
      continue;
    }
    if (fields === null) {
      continue; // made there and already here (its save landed): which of its properties changed since is unknown, the scene's stay
    }
    // bindings: what this tab added and removed, onto the ones the element has now
    const loaded = before ? ({ ...el, boundElements: before.boundElements } as LiveEl) : undefined;
    const next = overlay(current, el, fields, loaded);
    if (fields.some((field) => !sameValue(next[field], current[field]))) {
      elements.push({ ...next, version: Math.max(current.version, el.version) + 1, versionNonce: el.versionNonce }); // (an edit the element has already: nothing to put)
    }
  }
  return { elements, doc: withHeldDoc(doc, held.doc ?? {}) };
};

/**
 * What of kept edits applyHeld can't put yet: changes to elements the scene
 * doesn't have (another tab's new element it hasn't sent yet). null: none.
 */
export const heldLeft = (canvas: (id: string) => LiveEl | undefined, held: unknown): HeldEdits | null => {
  if (!isHeldEdits(held)) {
    return null;
  }
  const elements = held.elements.filter(({ el, fields }) => fields !== null && !canvas(el.id));
  return elements.length ? { writer: held.writer, at: held.at, ...(held.sceneId ? { sceneId: held.sceneId } : {}), elements, doc: {} } : null;
};

/**
 * A scene (its JSON as the room keeps it) with kept edits on top (applyHeld):
 * what a tab changed while it held another tab's copy, sent without opening
 * the scene. changed: false when nothing of it is left to put.
 */
export const sceneWithHeld = (json: string, held: unknown): { json: string; changed: boolean; left: HeldEdits | null } => {
  const data = JSON.parse(json) as { elements?: unknown; appState?: Record<string, unknown> } & Record<string, unknown>;
  const elements = Array.isArray(data.elements) ? (data.elements as LiveEl[]) : [];
  const byId = new Map(elements.map((el) => [el.id, el]));
  const put = applyHeld((id) => byId.get(id), held, { kurviqComments: data.kurviqComments, kurviqFonts: data.kurviqFonts });
  for (const el of put.elements) {
    byId.set(el.id, el);
  }
  const lists: Record<string, unknown> = {};
  const appState = { ...data.appState };
  for (const [key, value] of Object.entries(put.doc)) {
    if ((DOC_LISTS as readonly string[]).includes(key)) {
      lists[key] = value;
    } else {
      appState[key] = value;
    }
  }
  const docNow = (key: string) => ((DOC_LISTS as readonly string[]).includes(key) ? data[key] : data.appState?.[key]);
  const changed = put.elements.length > 0 || Object.entries(put.doc).some(([key, value]) => !sameDocField(key, value, docNow(key)));
  return { json: JSON.stringify({ ...data, ...lists, elements: [...byId.values()], appState }), changed, left: heldLeft((id) => byId.get(id), held) };
};

/** what a live session starts from: the controller's base and whether the canvas differs from it */
export type LiveStart = { base: string | null; dirty: boolean };

/** the unanswered batches a tab keeps for a scene (IndexedDB), with the seq they wait on, and the groups the room refused (kept here) */
export type SavedPending = { seq: number | null; at: number; batches: LiveBatch[]; kept?: KeptGroup[] };

/**
 * How long the room can tell whether it has a batch (online/server/src/retention.ts
 * LANDED_DAYS, 60 days, less a day for clocks): a batch waiting longer is never
 * sent again (the session keeps the canvas as a copy instead, cloudLive), and a
 * closed tab's kept list nobody took over is deleted after this long.
 */
export const LANDED_KNOWN_MS = 59 * 24 * 3_600_000;

const isSaved = (value: unknown): value is SavedPending =>
  !!value && typeof value === "object" && Array.isArray((value as SavedPending).batches) && typeof (value as SavedPending).at === "number";

/** a kept list's batches, each with the time it was collected (lists of older bundles: the list's) */
const datedBatches = (saved: SavedPending) => saved.batches.map((batch) => (batch.at === undefined ? { ...batch, at: saved.at } : batch));

/**
 * Which kept lists of unanswered batches a starting session takes over:
 * this tab's own (a reload) and those of tabs that are gone, each only if it
 * waits on the version the session starts from (`base`). A list waiting on
 * another version is stale: the session let go of the scene meanwhile and
 * the controller's whole-scene merge saved it (asking the room about it
 * would send old values again). Open tabs' lists stay theirs, a closed
 * tab's list on another version stays for a tab starting from that one, for
 * LANDED_KNOWN_MS. A list on the right version is taken however old it is:
 * the room is asked about its batches, and one too old for that is never
 * sent again (LiveDoc.sentBefore). `drop`: the owners whose lists are
 * deleted (taken over here, this tab's stale one, broken or old ones).
 */
export const savedToRestore = (
  entries: ReadonlyArray<readonly [owner: string, saved: unknown]>,
  { tab, base, alive, now }: { tab: string; base: string | null; alive: (owner: string, saved: unknown) => boolean; now: number },
) => {
  const take: SavedPending[] = [];
  const drop: string[] = [];
  for (const [owner, saved] of entries) {
    const mine = owner === tab;
    if (!mine && alive(owner, saved)) {
      continue;
    }
    const kept = isSaved(saved) ? saved : null;
    if (kept && base !== null && String(kept.seq) === base) {
      take.push(kept);
      drop.push(owner);
    } else if (mine || !kept || now - kept.at > LANDED_KNOWN_MS) {
      drop.push(owner);
    }
  }
  take.sort((a, b) => a.at - b.at);
  return { batches: take.flatMap(datedBatches), kept: take.flatMap((saved) => (Array.isArray(saved.kept) ? saved.kept : [])), drop };
};

/**
 * Start a session's LiveDoc from the controller's base version. Not dirty:
 * the canvas is that version. Dirty: the base is loaded (tried `tries` times),
 * and what the canvas changed against it is sent. No base, or the base can't
 * be read: false, the scene stays with the controller's whole-scene merge
 * (the canvas is never sent as if it were all new).
 */
export const startLive = async (
  doc: LiveDoc,
  took: LiveStart,
  now: { elements: readonly LiveEl[]; doc: LiveDocFields },
  loadBase: (seq: number) => Promise<{ elements: LiveEl[]; doc: LiveDocFields }>,
  { tries = 3, wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) } = {},
): Promise<boolean> => {
  const base = took.base && /^\d+$/.test(took.base) ? Number(took.base) : null;
  if (base === null) {
    return false;
  }
  if (!took.dirty) {
    doc.start(base, now.elements, now.doc);
    return true;
  }
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const loaded = await loadBase(base); // NOSONAR S9382: tried again in order on purpose
      doc.start(base, loaded.elements, loaded.doc);
      return true;
    } catch {
      if (attempt < tries - 1) {
        await wait(1_000 * 2 ** attempt); // NOSONAR S9382: tried again in order on purpose
      }
    }
  }
  return false;
};
