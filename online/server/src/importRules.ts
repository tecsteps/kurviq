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
//   imported as, so the room applies only the properties Drive changed when
//   the cloud scene changed that element since (per-property rebase). Elements
//   Drive didn't touch stay as they are in the cloud; an element Drive removed
//   goes only if nobody changed it in the cloud since.

import { changedFields } from "../../../scenes-mcp/elementContent.mjs";

import { APP_STATE_KEYS, isEl } from "./room/core";

import type { Doc, El, ElementChange } from "./room/core";

/** per element of the Drive file: [its version, its versionNonce, the version the cloud scene had for it after the import] */
export type DriveStamps = Record<string, [number, number, number]>;

/** what Kurviq knows of a Drive file's content as last imported (drive_files.drive_state) */
export type DriveState = { elements: DriveStamps; appState: Record<string, unknown> };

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
 * What Kurviq notes of a Drive file after an import or merge: each element's
 * stamp in Drive and its version in the cloud scene (cloudVersion: by id;
 * missing: 0, e.g. an element the room didn't take).
 */
export const driveStateOf = (elements: El[], appState: Record<string, unknown> | undefined, cloudVersion: (id: string) => number | undefined): DriveState => {
  const stamps: DriveStamps = {};
  for (const el of elements) {
    stamps[el.id] = [el.version, el.versionNonce, cloudVersion(el.id) ?? 0];
  }
  return { elements: stamps, appState: keptAppState(appState) };
};

/** changed in Drive since the import (a new stamp, or new) */
const changedInDrive = (el: El, stamp: [number, number, number] | undefined) => !stamp || stamp[0] !== el.version || stamp[1] !== el.versionNonce;

/** the ids of the Drive file's elements that changed since the import (whose import version is needed as merge base) */
export const changedIds = (elements: El[], known: DriveState) => elements.filter((el) => changedInDrive(el, known.elements[el.id])).map((el) => el.id);

/**
 * The element changes of a merge: Drive's changed and new elements (based on
 * the version they were imported as; `bases` has the element as it was then,
 * by id, if still kept: only the properties Drive changed are applied on top
 * of later cloud changes), and elements Drive removed that the cloud didn't
 * change since.
 */
export const mergeChanges = (elements: El[], known: DriveState, current: Map<string, El>, bases: Map<string, El>): ElementChange[] => {
  const changes: ElementChange[] = [];
  const inDrive = new Set<string>();
  for (const el of elements) {
    inDrive.add(el.id);
    const stamp = known.elements[el.id];
    if (!changedInDrive(el, stamp)) {
      continue;
    }
    if (!stamp) {
      changes.push({ el });
      continue;
    }
    const base = bases.get(el.id);
    const fields: string[] | null = base ? changedFields(base, el) : null;
    if (fields?.length === 0) {
      continue; // saved again in Drive without a change
    }
    changes.push({ el, base: stamp[2], fields });
  }
  for (const [id, stamp] of Object.entries(known.elements)) {
    const stored = current.get(id);
    if (!inDrive.has(id) && stored && !stored.isDeleted && stored.version === stamp[2]) {
      changes.push({ el: { ...stored, isDeleted: true }, base: stored.version, fields: ["isDeleted"] });
    }
  }
  return changes;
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
