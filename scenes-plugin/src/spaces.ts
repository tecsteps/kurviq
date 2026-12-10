// Kurviq: which scenes a browser tab works with (its "space"). Each space
// keeps its own scenes in the browser (see ./storage.ts):
//  - ""             the scenes made while signed out (no account)
//  - "a:<email>"    one Google account's own scenes (its Kurviq folder in
//                   Drive): accounts never see each other's scenes, even in
//                   one browser
//  - "c:<email>"    one account's scenes in Kurviq cloud (Kurviq's server,
//                   ./homes/cloud.ts), once cloud scenes are on for it; its
//                   Drive space ("a:") stays as it was
//  - "f:<fileId>"   a scene someone shared (one Drive file)
//  - "d:<folderId>" a folder someone shared (their Kurviq folder, read and
//                   written through Kurviq's server with the owner's sign-in)
//  - "k:<sceneId>"  a Kurviq cloud scene someone shared (its id: a UUID),
//                   reached at /s/<sceneId>/<name> with whoever is signed in
// Pure helpers only (no storage access), so they can be tested.

import { freeName } from "../../scenes-mcp/sceneName.mjs";

import type { SceneMeta, ScenesMeta } from "./storage";

/** the space of a shared scene ("f:<fileId>") or folder ("d:<folderId>"), set while one is open */
export const SPACE_KEY = "kurviq-space";
/** the space of the user's own scenes ("a:<email>"; none = signed out) */
export const OWN_SPACE_KEY = "kurviq-own-space";
/** before spaces per account: the account the signed-out space ("") was synced with */
export const LEGACY_ACCOUNT_KEY = "kurviq-drive-account";

/** key used for the scene that has not been named / saved yet */
export const UNTITLED = "\u0000untitled";

const SHARED_RE = /^(?:[fd]:[\w-]{10,200}|k:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const CLOUD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** a Kurviq cloud scene's id (a UUID), as opposed to a Google Drive file id (they never have this form) */
export const isCloudSceneId = (id: string | null | undefined): id is string => !!id && CLOUD_ID_RE.test(id);

/** the space of a cloud scene someone shared ("k:<sceneId>") */
export const cloudSceneSpace = (sceneId: string) => `k:${sceneId}`;

/** the cloud scene a space is ("k:<sceneId>"), else null */
export const sharedCloudIdOf = (space: string) => (space.startsWith("k:") && isCloudSceneId(space.slice(2)) ? space.slice(2) : null);
const ACCOUNT_RE = /^[ac]:[^\s@/]{1,200}@[^\s@/]{1,200}$/;

/** an account's id in spaces: its email, lowercased */
export const accountKey = (email: string) => email.trim().toLowerCase();

/** the space of an account's own scenes (in Kurviq cloud: "c:", else Drive's "a:") */
export const ownSpaceOf = (email: string, cloud = false) => `${cloud ? "c" : "a"}:${accountKey(email)}`;

/** the space keeps its scenes in Kurviq cloud (an account's own, or one cloud scene someone shared) */
export const isCloudSpace = (space: string) => space.startsWith("c:") || space.startsWith("k:");

/** the account a space belongs to (null: the signed-out space or a shared scene's / folder's) */
export const spaceAccountOf = (space: string) => (ACCOUNT_RE.test(space) ? space.slice(2) : null);

/** a shared scene's or folder's space (it works with whoever is signed in) */
const isSharedSpace = (space: string) => space.startsWith("f:") || space.startsWith("d:") || space.startsWith("k:");

/** suffix of a space's storage keys */
export const spaceSuffix = (space: string) => (space ? `@${space}` : "");

/**
 * This tab's space from what is stored: an open shared scene wins, then the
 * account's own scenes, else the signed-out space. Invalid values (e.g. the
 * repository spaces of versions before Drive) count as unset.
 */
export const pickSpace = (shared: string | null, own: string | null) => {
  if (shared && SHARED_RE.test(shared)) {
    return shared;
  }
  if (own && ACCOUNT_RE.test(own)) {
    return own;
  }
  return "";
};

/**
 * Where this tab's own scenes must be, given who is signed in (null: stay).
 * Signed in: that account's space. Signed out (or the sign-in expired): the
 * tab stays, unless the signed-out space still holds an account's scenes from
 * before spaces per account (legacy), which go to that account's space. A
 * shared scene's or folder's space never moves (it is not an account's).
 */
export const ownSpaceTarget = (space: string, email: string | null, legacy: string | null, cloud = false): string | null => {
  if (isSharedSpace(space)) {
    return null;
  }
  if (email) {
    const own = ownSpaceOf(email, cloud);
    return own === space ? null : own;
  }
  if (space === "" && legacy) {
    return ownSpaceOf(legacy);
  }
  return null;
};

export type SpaceMove = { from: string; to: string; keepSync: boolean };

/**
 * Scenes that move along when the tab goes from one space to another. Only
 * the signed-out space gives scenes away: before spaces per account it held
 * the last account's scenes (legacy: they go to that account with their sync
 * state, whoever signs in now); else its scenes were made signed out and go
 * to the account signing in, local only, offered for Drive in the dialog
 * after sign-in. An account's scenes never move to another account.
 */
export const spaceMoves = (from: string, to: string, legacy: string | null): SpaceMove[] => {
  if (from !== "") {
    return [];
  }
  if (legacy) {
    return [{ from: "", to: ownSpaceOf(legacy), keepSync: true }];
  }
  if (!to) {
    return [];
  }
  return [{ from: "", to, keepSync: false }];
};

/**
 * A scene coming from another Drive (or none): kept in this browser only,
 * offered for Drive at sign-in. Its sync state was about another account's
 * Drive and is dropped.
 */
export const asLocalOnly = (meta: SceneMeta): SceneMeta => {
  const copy: SceneMeta = { ...meta, baseMd5: null, localOnly: true };
  for (const field of ["remoteMd5", "conflict", "renamedFrom", "adopt", "keptLocal", "live"] as const) {
    delete copy[field];
  }
  return copy;
};

/** a name not taken yet: "Plan", "Plan (2)", … (shared with the server, ../../scenes-mcp/sceneName.mjs) */
export { freeName };

/**
 * The metadata of `target` with the scenes of `source` added. Scenes whose
 * name `target` has already get a free name (and lose their sync state: in
 * Drive they live under the old name). The untitled scene stays untitled
 * unless `target` has one; then it gets the name "Untitled". renames maps
 * each moved scene's key (UNTITLED for the untitled one) to its new key.
 * The source's open scene becomes the open one: the user was looking at it.
 */
export const mergeSpaceMeta = (target: ScenesMeta | null, source: ScenesMeta, keepSync: boolean) => {
  const merged = mergeBase(target, source, keepSync);
  const renames = new Map<string, string>();
  const taken = (name: string) => name in merged.scenes || name in merged.pendingDeletes;
  for (const [name, meta] of Object.entries(source.scenes)) {
    if (name !== UNTITLED) {
      const to = freeName(name, taken);
      merged.scenes[to] = keepSync && to === name ? { ...meta } : asLocalOnly(meta);
      renames.set(name, to);
    }
  }
  const untitled = source.scenes[UNTITLED];
  if (untitled) {
    const to = merged.scenes[UNTITLED] ? freeName("Untitled", taken) : UNTITLED;
    merged.scenes[to] = to === UNTITLED ? { ...untitled } : { ...asLocalOnly(untitled), dirty: true };
    renames.set(UNTITLED, to);
  }
  const current = renames.get(source.current ?? UNTITLED);
  if (current !== undefined) {
    merged.current = current === UNTITLED ? null : current;
    merged.baseline = null;
  }
  return { meta: merged, renames };
};

/** what a merge starts from: a copy of `target`, or the source's settings without scenes */
const mergeBase = (target: ScenesMeta | null, source: ScenesMeta, keepSync: boolean): ScenesMeta => {
  if (target) {
    return { ...target, scenes: { ...target.scenes }, pendingDeletes: { ...target.pendingDeletes } };
  }
  return { ...source, scenes: {}, pendingDeletes: keepSync ? { ...source.pendingDeletes } : {}, current: null, baseline: null };
};

/**
 * The record of which space's scene the editor's stored canvas belongs to
 * (the editor keeps one canvas for every space in the browser). scene null:
 * the untitled draft; space null: nobody's (the canvas was cleared).
 */
export type CanvasOwner = { space: string | null; scene: string | null };

/** the record from its stored form; null: none or not valid (versions before it wrote none) */
export const parseCanvasOwner = (raw: string | null): CanvasOwner | null => {
  let owner: Partial<CanvasOwner> | null = null;
  try {
    owner = raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
  const valid = (value: unknown) => value === null || typeof value === "string";
  if (!owner || typeof owner !== "object" || !valid(owner.space) || !valid(owner.scene)) {
    return null;
  }
  return { space: owner.space ?? null, scene: owner.scene ?? null };
};

/** the stored canvas is the scene `scene` (null: the untitled draft) of `space`; null: no record, nobody can tell */
export const canvasBelongsTo = (owner: CanvasOwner | null, space: string, scene: string | null): boolean | null =>
  owner === null ? null : owner.space === space && owner.scene === scene;

/**
 * The space whose untitled draft the stored canvas is, when that is not the
 * open scene `scene` of `space` (another space's draft, or this space's
 * while a named scene is open); else null
 */
export const otherDraftSpace = (owner: CanvasOwner | null, space: string, scene: string | null) => {
  const draftSpace = owner?.scene === null ? owner.space : null;
  if (draftSpace === null || (draftSpace === space && scene === null)) {
    return null;
  }
  return draftSpace;
};
