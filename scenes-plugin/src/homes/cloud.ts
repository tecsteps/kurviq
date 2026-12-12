// The Kurviq cloud home: scenes on Kurviq's server (online/server, reached
// through kurviq.com/api/scenes, signed in with Google). Versions are the
// scene's sequence numbers (as strings); any older one can be loaded, so the
// controller merges offline work element by element exactly like Drive's.
// Live editing with others joins the open scene through ../online/cloudLive.ts.

import { IS_SERVER_TAB } from "../serverTabMode";

import type { HomeContent, HomeError, HomeHistoryEntry, HomeListing, HomeStatus, ListedScene, SceneHome } from "./types";

type Fetch = typeof fetch;

/** a scene as the server lists it */
export type CloudScene = {
  id: string;
  name: string;
  version: string;
  updatedAt: string;
  role: "owner" | "write" | "comment" | "read";
  linkAccess: "none" | "read" | "comment" | "write";
  shared: boolean;
  owner: { email: string; name: string | null };
};

const API = "/api/scenes";

const homeError = (message: string, status: number, extra: Partial<HomeError> = {}): HomeError => Object.assign(new Error(message), { status, ...extra });

/** a batch id: lets the server see a save sent twice */
const batchId = () => `s-${crypto.randomUUID()}`;

/** an agent's request id the server takes as a save's batch id (contract: ≤ 64 characters) */
const AGENT_REQUEST_RE = /^[\w.:-]{1,64}$/;

/**
 * The batch id of an agent's edit, from the request id the tools gave it
 * ("agent:<requestId>"): sent again (a retry after a lost answer, a crash,
 * another tab), the server stores it once. null: no usable request id.
 */
export const agentBatchOf = (requestId: unknown) => (typeof requestId === "string" && AGENT_REQUEST_RE.test(requestId) ? `agent:${requestId}` : null);

/** how a save is pinned: the scene's id resolved when it was read, the batch id of an agent's request */
export type SavePin = { id?: string; batch?: string | null };

/** the image ids a scene file carries */
const fileIdsOf = (json: string): string[] => {
  try {
    const files = (JSON.parse(json) as { files?: Record<string, unknown> }).files;
    return files && typeof files === "object" ? Object.keys(files) : [];
  } catch {
    return [];
  }
};

/**
 * A scene file without the images the server has already (it keeps each
 * image once, by id): a save sends only new images, not every image again.
 */
export const withoutKnownFiles = (json: string, known: Set<string> | undefined) => {
  if (!known?.size) {
    return json;
  }
  try {
    const data = JSON.parse(json) as { files?: Record<string, unknown> };
    if (!data.files || typeof data.files !== "object") {
      return json;
    }
    const files = Object.fromEntries(Object.entries(data.files).filter(([id]) => !known.has(id)));
    return JSON.stringify({ ...data, files });
  } catch {
    return json;
  }
};

/** a version the server can name (a sequence number) */
const VERSION_RE = /^\d{1,15}$/;

/**
 * account: the Google account the tab's space belongs to. Sent with every
 * request: the Worker refuses it when another account is signed in now
 * (another tab switched accounts), so this tab never writes into that
 * account's cloud.
 */
/** why a reader's tab saves nothing (the bar above the canvas) */
export const READ_ONLY_TEXT = "you have read-only access to this scene";
/** a shared scene's space whose scene this account may not open (any more) */
export const NO_ACCESS_TEXT = "You no longer have access to this scene";

/**
 * sharedScene: in the space of a cloud scene someone shared ("k:<id>",
 * ../spaces.ts), its id: the home holds that one scene (by its name), makes
 * none, and is read only for a Read-only member. Else the account's own.
 */
/**
 * fresh (the server tab, ../serverTabMode.ts): every operation resolves the
 * scene's id from a listing read for it (nothing remembered between
 * operations), and a rename or trash names the version it acts on (?base=).
 */
export const cloudHomeOf = (
  fetchImpl: Fetch = (...args) => fetch(...args),
  account: () => string | null = () => null,
  sharedScene: () => string | null = () => null,
  { fresh = false }: { fresh?: boolean } = {},
) => {
  const ids = new Map<string, string>();
  /** per scene id: the images the server is known to have */
  const knownFiles = new Map<string, Set<string>>();
  const noteFiles = (id: string, json: string) => {
    const known = knownFiles.get(id) ?? new Set<string>();
    for (const fileId of fileIdsOf(json)) {
      known.add(fileId);
    }
    knownFiles.set(id, known);
  };
  const scenes = new Map<string, CloudScene>();
  /** the cloud scenes others shared with this account ("Shared with me") */
  let shared: CloudScene[] = [];
  const status: HomeStatus = { online: null, lastFetchAt: null, lastError: null, readOnly: null };

  /** one request; errors as HomeErrors (offline: not reachable, try later) */
  const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
    let res: Response;
    try {
      const owner = account();
      res = await fetchImpl(path, {
        credentials: "same-origin",
        ...init,
        headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), ...(owner ? { "X-Kurviq-Account": owner } : {}), ...init.headers },
      });
    } catch {
      status.online = false;
      status.lastError = "Kurviq's server can't be reached";
      throw homeError(status.lastError, 0, { offline: true });
    }
    if (res.ok) {
      status.online = true;
      status.lastError = null;
      return res;
    }
    const body = (await res.json().catch(() => ({}))) as { error?: string; remoteVersion?: string; exists?: boolean; notConnected?: boolean; readOnly?: boolean; offline?: boolean };
    const message = body.error ?? `Kurviq's server answered ${res.status}`;
    // not reachable (the Worker's 502 / a gateway): try again later; a 500 is a real error
    const offline = body.offline === true || [502, 503, 504].includes(res.status);
    status.online = !offline;
    status.lastError = message;
    throw homeError(message, res.status, {
      ...(offline ? { offline: true } : {}),
      ...(body.remoteVersion ? { remoteVersion: body.remoteVersion } : {}),
      ...(body.exists ? { exists: true } : {}),
      ...(res.status === 401 || body.notConnected ? { notConnected: true } : {}),
      ...(body.readOnly ? { readOnly: true } : {}),
    });
  };

  const json = async <T>(path: string, init?: RequestInit) => (await (await call(path, init)).json()) as T;

  /** the scene with this id goes from the listing (under whatever name it is listed now); its entry, if it had one */
  const dropId = (id: string) => {
    let entry: CloudScene | undefined;
    for (const [name, known] of [...ids]) { // NOSONAR S7747: a copy, the loop deletes from this map
      if (known === id) {
        entry ??= scenes.get(name);
        ids.delete(name);
        scenes.delete(name);
      }
    }
    return entry;
  };

  const remember = (list: CloudScene[]) => {
    ids.clear();
    scenes.clear();
    const only = sharedScene();
    shared = list.filter((scene) => scene.shared);
    for (const scene of list) {
      if (only ? scene.id === only : !scene.shared) {
        ids.set(scene.name, scene.id);
        scenes.set(scene.name, scene);
      }
    }
  };

  /** the shared scene of this space, opened through its link (not added by email): the server names it on its own */
  const sceneById = async (id: string): Promise<CloudScene | null> => {
    try {
      const res = await call(`${API}/${id}/members`);
      const info = (await res.json()) as Pick<CloudScene, "id" | "name" | "version" | "updatedAt" | "role" | "linkAccess" | "owner">;
      return { ...info, shared: true };
    } catch (error) {
      if ((error as HomeError).status === 404) {
        return null;
      }
      throw error;
    }
  };

  const refresh = async () => {
    const list = (await json<{ scenes: CloudScene[] }>(API)).scenes;
    const only = sharedScene();
    if (only && !list.some((scene) => scene.id === only)) {
      // open to this account through the link: its version comes with its first load
      const linked = await sceneById(only);
      if (!linked) {
        // removed, or the link switched off: the scene stays as it was here, read only, nothing is synced (and nothing deleted)
        status.lastError = NO_ACCESS_TEXT;
        status.readOnly = NO_ACCESS_TEXT;
        throw homeError(NO_ACCESS_TEXT, 403, { readOnly: true });
      }
      list.push(linked);
    }
    remember(list);
    const mine = only ? [...scenes.values()][0] : null;
    status.readOnly = mine?.role === "read" ? READ_ONLY_TEXT : null;
    status.lastFetchAt = new Date().toISOString();
  };

  /** a scene's id (the list is read again when the name is unknown, or always: fresh); null: not there */
  const idOf = async (name: string) => {
    if (fresh || !ids.has(name)) {
      await refresh();
    }
    return ids.get(name) ?? null;
  };

  const needId = async (name: string) => {
    const id = await idOf(name);
    if (!id) {
      throw homeError(`Scene not found: ${name}`, 404);
    }
    return id;
  };

  /** a scene's content, version and id (the id: to save the edit to the scene that was read) */
  const loadWithId = async (name: string, version?: string): Promise<HomeContent & { id: string }> => {
    if (version !== undefined && !VERSION_RE.test(version)) {
      // e.g. a Drive revision: never answered with the current scene (an agent would miss the user's changes)
      throw homeError(`Version ${version} of "${name}" not found`, 404);
    }
    const id = await needId(name);
    const query = version ? `?version=${version}` : "";
    const res = await call(`${API}/${id}${query}`);
    const text = await res.text();
    const got = res.headers.get("X-Kurviq-Version") ?? "0";
    if (version && got !== version) {
      throw homeError(`Version ${version} of "${name}" not found`, 404);
    }
    noteFiles(id, text);
    return { json: text, version: got, id };
  };

  const load = async (name: string, version?: string): Promise<HomeContent> => {
    const { json, version: got } = await loadWithId(name, version);
    return { json, version: got };
  };

  const create = async (name: string, content: string, source?: string) => {
    if (sharedScene()) {
      throw homeError("Only the shared scene opens here: new scenes go to your own scenes", 403, { readOnly: true });
    }
    try {
      const made = await json<{ id: string; version: string }>(API, { method: "POST", body: JSON.stringify({ name, json: content, ...(source?.startsWith("agent") ? { kind: "agent" } : {}) }) });
      ids.set(name, made.id);
      noteFiles(made.id, content);
      return { version: made.version, changed: true };
    } catch (error) {
      if ((error as HomeError).status === 409) {
        // someone (another tab) made it first: the version it has, for the merge
        await refresh();
        const scene = scenes.get(name);
        throw homeError(`A scene named "${name}" already exists`, 409, { remoteVersion: scene?.version ?? null, exists: true });
      }
      throw error;
    }
  };

  const saveWith = async (name: string, content: string, base: string | undefined, source: string | undefined, batch: string, known?: string) => {
    const id = known ?? (await idOf(name));
    if (!id) {
      if (base !== undefined && base !== "none") {
        // saved against a version, but the scene is gone (deleted elsewhere): not made again silently
        throw homeError(`"${name}" was deleted in the meantime`, 409, { remoteVersion: null });
      }
      return create(name, content, source);
    }
    if (base === "none") {
      throw homeError(`A scene named "${name}" already exists`, 409, { remoteVersion: scenes.get(name)?.version ?? null, exists: true });
    }
    const saved = await json<{ version: string; changed: boolean; drawingIgnored?: boolean }>(`${API}/${id}`, {
      method: "PUT",
      ...(batch.startsWith("agent:") ? { headers: { "X-Kurviq-Batch": batch } } : {}),
      body: JSON.stringify({
        json: withoutKnownFiles(content, knownFiles.get(id)),
        batch,
        ...(base === undefined ? {} : { base }),
        ...(source?.startsWith("agent") ? { kind: "agent" } : {}),
      }),
    });
    noteFiles(id, content);
    const scene = scenes.get(name);
    if (scene) {
      scene.version = saved.version;
    }
    return saved;
  };

  const home: SceneHome & {
    sceneOf(name: string): CloudScene | null;
    idOf(name: string): Promise<string | null>;
    forget(name: string): void;
    agentVersion(name: string): Promise<{ version: string; at: string } | null>;
    /**
     * A save under a given change id: sent again (the answer lost), the room
     * stores it once. drawingIgnored: the room took only the comments (this
     * account may only comment), its drawing changes were discarded.
     */
    saveOnce(name: string, content: string, base: string, batch: string): Promise<{ version: string; changed: boolean; drawingIgnored?: boolean }>;
    /** the cloud scenes others shared with this account (as last listed) */
    sharedScenes(): CloudScene[];
    loadWithId(name: string, version?: string): Promise<HomeContent & { id: string }>;
    /** an agent's save: to the scene id it read (pin.id), under its request's batch id (pin.batch) */
    savePinned(name: string, content: string, base: string | undefined, source: string | undefined, pin: SavePin): Promise<{ version: string; changed: boolean; drawingIgnored?: boolean }>;
  } = {
    kind: "cloud",
    label: "Kurviq cloud",
    capabilities: {
      sync: "merge",
      history: true,
      presence: "live",
      sharing: "none",
      publicLinks: false,
      moveMarker: false,
      needsSignIn: true,
    },

    list: async (): Promise<HomeListing> => {
      await refresh();
      const listed: ListedScene[] = [...scenes.values()].map((scene) => ({
        name: scene.name,
        version: scene.version,
        updatedAt: scene.updatedAt,
        // no `id`: the app reads a listed id as a Google Drive file id (sharing, the pen); the home keeps its ids itself
        ...(scene.linkAccess === "none" ? {} : { public: true }),
      }));
      return { scenes: listed, status: { ...status } };
    },

    load,
    loadWithId,

    save: (name, content, base, source) => saveWith(name, content, base, source, batchId()),

    savePinned: (name, content, base, source, pin) => saveWith(name, content, base, source, pin.batch ?? batchId(), pin.id),

    saveOnce: (name, content, base, batch) => saveWith(name, content, base, undefined, batch),


    remove: async (name, given, known) => {
      // queued with its id: that scene, never another one that has the name now
      const id = known ?? (await idOf(name));
      if (!id) {
        return; // already gone
      }
      // fresh: the version just listed, when none was given (the trash acts on what was seen)
      const base = given ?? (fresh ? scenes.get(name)?.version : undefined);
      // the server trashes it only while it is still at `base` (one statement: no change slips in between)
      const query = base && VERSION_RE.test(base) ? `?base=${base}` : "";
      if (base && !query) {
        throw homeError("The scene changed in the meantime", 409, { remoteVersion: scenes.get(name)?.version ?? null });
      }
      await call(`${API}/${id}${query}`, { method: "DELETE" });
      dropId(id); // by id: another scene that has the name now stays
    },

    rename: async (from, to, known) => {
      const id = known ?? (await needId(from));
      // fresh: only the version just listed is renamed (?base=; the server refuses it when the scene moved on)
      const listed = fresh ? scenes.get(from)?.version : undefined;
      const query = listed && VERSION_RE.test(listed) ? `?base=${listed}` : "";
      const renamed = await json<{ version: string }>(`${API}/${id}${query}`, { method: "PATCH", body: JSON.stringify({ name: to }) });
      // by id: the scene may be listed under another name than `from` by now (renamed elsewhere), and another one may have `from`
      const scene = dropId(id);
      if (scene) {
        scenes.set(to, { ...scene, name: to, version: renamed.version });
      }
      ids.set(to, id);
      return { version: renamed.version };
    },

    idFor: (name) => ids.get(name) ?? null,

    history: async (name): Promise<HomeHistoryEntry[]> => {
      const id = await needId(name);
      const { versions } = await json<{ versions: Array<{ version: string; at: string; author: string | null; agent: boolean }> }>(`${API}/${id}/history`);
      return versions.map((entry) => ({ id: entry.version, at: entry.at, author: entry.author, agent: entry.agent, version: entry.version }));
    },

    loadVersion: (name, entry) => load(name, entry.id),

    /** the version an agent saved last (null: none yet) */
    agentVersion: async (name: string) => {
      const id = await needId(name);
      return (await json<{ version: { version: string; at: string } | null }>(`${API}/${id}/agent-version`)).version;
    },

    sceneOf: (name) => scenes.get(name) ?? null,
    sharedScenes: () => shared,
    idOf,
    forget: (name) => {
      ids.delete(name);
      scenes.delete(name);
    },
  };
  return home;
};

/** the app's cloud home; the controller names the space's account (forAccount) or its shared scene (forScene) */
let spaceAccount: string | null = null;
let spaceScene: string | null = null;
export const cloudHome = Object.assign(
  cloudHomeOf(undefined, () => spaceAccount, () => spaceScene, { fresh: IS_SERVER_TAB }),
  {
    /** the account of this tab's space (set once, when the controller picks its home) */
    forAccount(email: string | null) {
      spaceAccount = email;
      return cloudHome;
    },
    /** the shared cloud scene of this tab's space ("k:<id>"), or null */
    forScene(sceneId: string | null) {
      spaceScene = sceneId;
      return cloudHome;
    },
  },
);
