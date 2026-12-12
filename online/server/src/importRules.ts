// The rules of the Drive import (phase 2, D9 in specs/2026-12-10-cloud-scenes-progress.md),
// without a database: what an import call does with a Drive file, and how a
// file that changed in Drive since its import is merged into its cloud scene.
//
// - Only the Drive owner imports a file as *the* scene of that file (one scene
//   per Drive file, drive_files); anyone else, or the owner who asks for it,
//   gets an ordinary new scene ("Make my own copy").
// - The same file (Drive's md5) again: nothing happens.
// - A file that changed in Drive since: per element into the cloud scene, by
//   the room's rule for live edits. An element counts as changed in Drive when
//   its version stamp (version + versionNonce, Excalidraw's own reconcile key)
//   is not the one imported last time; it is sent with the cloud version it was
//   imported as and only the properties Drive changed since the last import
//   (compared with the element as Drive had it then, kept in drive_state.base),
//   so a later cloud change of another property stays (per-property rebase). Elements
//   Drive didn't touch stay as they are in the cloud; an element Drive removed
//   goes only if nobody changed it in the cloud since.

import { changedFields } from "../../../scenes-mcp/elementContent.mjs";

import { APP_STATE_KEYS, isEl } from "./room/core";

import type { Doc, El, ElementChange } from "./room/core";

/** per element of the Drive file: [its version, its versionNonce, the version the cloud scene had for it after the import] */
export type DriveStamps = Record<string, [number, number, number]>;

/**
 * What Kurviq knows of a Drive file's content as last imported (drive_files.drive_state).
 * base: each element as Drive had it (the merge base of the next import; missing in imports
 * made before it was kept: there the cloud version it was imported as stands in).
 */
export type DriveState = { elements: DriveStamps; appState: Record<string, unknown>; base?: Record<string, El> };

/** the drive_files row of an imported file */
export type ImportRecord = { user_id: string; scene_id: string; pushed_md5: string | null; pushed_seq: number | null; drive_state: DriveState | null };

export type ImportAction = "unchanged" | "merge" | "new" | "copy" | "notOwner" | "trashed" | "otherAccount";

/** the same email address (Google's are case-insensitive) */
export const sameEmail = (a: unknown, b: unknown) => typeof a === "string" && typeof b === "string" && a.trim().length > 0 && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * What an import call does. record: the file's import (anyone's), scene: its
 * scene's state (null: deleted for good).
 */
export const importAction = ({
  userId,
  owner,
  copy,
  record,
  scene,
  md5,
}: {
  userId: string;
  owner: boolean;
  copy: boolean;
  record: Pick<ImportRecord, "user_id" | "pushed_md5"> | null;
  scene: { trashed: boolean } | null;
  md5: string;
}): ImportAction => {
  if (copy) {
    return "copy";
  }
  if (!owner) {
    return "notOwner";
  }
  if (record && record.user_id !== userId) {
    return "otherAccount";
  }
  if (!record || !scene) {
    return "new";
  }
  if (scene.trashed) {
    return "trashed";
  }
  return record.pushed_md5 === md5 ? "unchanged" : "merge";
};

/** the scene settings of a file Kurviq keeps (see APP_STATE_KEYS) */
export const keptAppState = (appState: Record<string, unknown> | undefined) =>
  Object.fromEntries(Object.entries(appState ?? {}).filter(([key]) => APP_STATE_KEYS.has(key)));

/** the elements of a Drive file that are elements */
export const driveElements = (elements: unknown[] | undefined): El[] => (elements ?? []).filter(isEl);

/**
 * A Drive file's entries taken apart: the valid elements (the room's rule,
 * isEl: a whole save refuses anything else; an old file with a few odd entries
 * is imported without them), how many were left out, and the ids of those
 * left out that still name an element (`kept`: a merge keeps that element as
 * the cloud has it, never takes it as removed in Drive); `unidentified`: some
 * left out name no element (no id, or an empty one): any element might be among them.
 */
export const splitDriveEntries = (entries: unknown[]): { elements: El[]; dropped: number; kept: Set<string>; unidentified: boolean } => {
  const elements: El[] = [];
  const kept = new Set<string>();
  let unidentified = false;
  for (const entry of entries) {
    if (isEl(entry)) {
      elements.push(entry);
    } else if (entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string" && (entry as { id: string }).id !== "") {
      kept.add((entry as { id: string }).id);
    } else {
      unidentified = true;
    }
  }
  return { elements, dropped: entries.length - elements.length, kept, unidentified };
};

/**
 * The ids a merge keeps as the cloud has them (never taken as removed in
 * Drive): the left-out entries' ids, and, when some left-out entry names no
 * element (`unidentified`), every element noted at the last import that the
 * file doesn't have as a valid element: that merge infers no removals.
 */
export const keptIds = (elements: El[], kept: ReadonlySet<string>, unidentified: boolean, known: DriveState): ReadonlySet<string> => {
  if (!unidentified) {
    return kept;
  }
  const inFile = new Set(elements.map((el) => el.id));
  return new Set([...kept, ...Object.keys(known.elements).filter((id) => !inFile.has(id))]);
};

/**
 * What Kurviq notes of a Drive file after an import or merge: each element's
 * stamp in Drive and its version in the cloud scene (cloudVersion: by id;
 * missing: 0, e.g. an element the room didn't take).
 */
export const driveStateOf = (elements: El[], appState: Record<string, unknown> | undefined, cloudVersion: (id: string) => number | undefined): DriveState => {
  const stamps: DriveStamps = {};
  const base: Record<string, El> = {};
  for (const el of elements) {
    stamps[el.id] = [el.version, el.versionNonce, cloudVersion(el.id) ?? 0];
    base[el.id] = el;
  }
  return { elements: stamps, appState: keptAppState(appState), base };
};

/** changed in Drive since the import (a new stamp, or new) */
const changedInDrive = (el: El, stamp: [number, number, number] | undefined) => stamp?.[0] !== el.version || stamp?.[1] !== el.versionNonce;

/** the ids of the Drive file's elements that changed since the import (whose import version is needed as merge base) */
export const changedIds = (elements: El[], known: DriveState) => elements.filter((el) => changedInDrive(el, known.elements[el.id])).map((el) => el.id);

/**
 * The properties Drive changed since `base` (Drive's element as last
 * imported): changedFields leaves the z-order (index) out as volatile, but a
 * reorder in Drive is a change to carry.
 */
export const driveChangedFields = (base: El, el: El): string[] => {
  const fields: string[] = changedFields(base, el);
  if ((base.index ?? null) !== (el.index ?? null) && !fields.includes("index")) {
    fields.push("index");
  }
  return fields;
};

/** one Drive element's change for the merge (null: Drive didn't change it); `base`: Drive's element as last imported, if known */
const driveChangeOf = (el: El, stamp: [number, number, number] | undefined, base: El | undefined): ElementChange | null => {
  if (!changedInDrive(el, stamp)) {
    return null;
  }
  if (!stamp) {
    return { el };
  }
  const fields = base ? driveChangedFields(base, el) : null;
  if (fields?.length === 0) {
    return null; // saved again in Drive without a change
  }
  // with the properties known, only those go on top of the cloud's element (base null: also when the cloud didn't
  // change it since, whose merged version may carry earlier cloud edits Drive never had); else Drive's element whole
  return { el, base: fields ? null : stamp[2], fields };
};

/**
 * The element changes of a merge: Drive's changed and new elements (based on
 * the cloud version they were imported as, with only the properties Drive
 * changed since the last import: those are applied on top of later cloud
 * changes), and elements Drive removed that the cloud didn't change since.
 * `cloudBases`: for an import record without known.base, the elements as the
 * cloud stored them at the import (by id, where still kept). `kept`: ids of
 * entries of the file that are not valid elements: not taken as removed.
 */
export const mergeChanges = (elements: El[], known: DriveState, current: Map<string, El>, cloudBases: Map<string, El> = new Map(), kept: ReadonlySet<string> = new Set()): ElementChange[] => {
  const changes: ElementChange[] = [];
  const inDrive = new Set<string>(kept);
  for (const el of elements) {
    inDrive.add(el.id);
    // Drive's element as last imported; an old import record: the cloud version it was imported as (may carry cloud edits)
    const change = driveChangeOf(el, known.elements[el.id], known.base ? known.base[el.id] : cloudBases.get(el.id));
    if (change) {
      changes.push(change);
    }
  }
  for (const [id, stamp] of Object.entries(known.elements)) {
    const stored = current.get(id);
    if (!inDrive.has(id) && stored && !stored.isDeleted && stored.version === stamp[2]) {
      changes.push({ el: { ...stored, isDeleted: true }, base: stored.version, fields: ["isDeleted"] });
    }
  }
  return changes;
};

/** the noted state after a merge, with what was noted before for the `kept` entries (not valid elements this time: their next merge compares with the last valid one) */
export const withKept = (state: DriveState, known: DriveState, kept: ReadonlySet<string>): DriveState => {
  for (const id of kept) {
    if (known.elements[id]) {
      state.elements[id] = known.elements[id];
    }
    if (known.base?.[id] && state.base) {
      state.base[id] = known.base[id];
    }
  }
  return state;
};

/** the doc fields of a merge: settings Drive changed since the import, comments and fonts (merged by id in the room) */
export const mergeDocOf = (doc: Doc, known: DriveState): Doc => {
  const settings = keptAppState(doc.appState);
  const changed = Object.fromEntries(Object.entries(settings).filter(([key, value]) => JSON.stringify(known.appState[key]) !== JSON.stringify(value)));
  const out: Doc = { kurviqComments: doc.kurviqComments ?? [] };
  if (Object.keys(changed).length) {
    out.appState = changed;
  }
  if (doc.kurviqFonts) {
    out.kurviqFonts = doc.kurviqFonts;
  }
  return out;
};

/** a scene name from a Drive file name ("Plan.excalidraw" → "Plan") */
export const sceneNameOfFile = (name: unknown) => {
  const text = typeof name === "string" ? name.trim() : "";
  return text.toLowerCase().endsWith(".excalidraw") ? text.slice(0, -".excalidraw".length).trim() : text;
};

/** what the import report says for each outcome */
export const IMPORT_DETAIL = {
  imported: "imported",
  copied: "copied",
  merged: "merged",
  unchanged: "unchanged",
} as const;
