// The Kurviq cloud home: scenes on Kurviq's server (online/server, reached
// through kurviq.com/api/scenes, signed in with Google). Versions are the
// scene's sequence numbers (as strings); any older one can be loaded, so the
// controller merges offline work element by element exactly like Drive's.
// Live editing with others joins the open scene through ../online/cloudLive.ts.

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

export const cloudHomeOf = (fetchImpl: Fetch = (...args) => fetch(...args)) => {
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
  const status: HomeStatus = { online: null, lastFetchAt: null, lastError: null, readOnly: null };

  /** one request; errors as HomeErrors (offline: not reachable, try later) */
  const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
    let res: Response;
    try {
      res = await fetchImpl(path, { credentials: "same-origin", ...init, headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers } });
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
    const offline = body.offline === true || res.status >= 500;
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

  const remember = (list: CloudScene[]) => {
    ids.clear();
    scenes.clear();
    for (const scene of list) {
      if (!scene.shared) {
        ids.set(scene.name, scene.id);
        scenes.set(scene.name, scene);
      }
    }
  };

  const refresh = async () => {
    remember((await json<{ scenes: CloudScene[] }>(API)).scenes);
    status.lastFetchAt = new Date().toISOString();
  };

  /** a scene's id (the list is read again when the name is unknown); null: not there */
  const idOf = async (name: string) => {
    if (!ids.has(name)) {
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

  const load = async (name: string, version?: string): Promise<HomeContent> => {
    const id = await needId(name);
    const query = version ? `?version=${encodeURIComponent(version)}` : "";
    const res = await call(`${API}/${id}${query}`);
    const text = await res.text();
    noteFiles(id, text);
    return { json: text, version: res.headers.get("X-Kurviq-Version") ?? "0" };
  };

  const create = async (name: string, content: string, source?: string) => {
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

  const home: SceneHome & {
    sceneOf(name: string): CloudScene | null;
    idOf(name: string): Promise<string | null>;
    forget(name: string): void;
    agentVersion(name: string): Promise<{ version: string; at: string } | null>;
  } = {
    kind: "cloud",
    label: "Kurviq cloud",
    capabilities: {
      sync: "merge",
      history: true,
      presence: "none",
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

    save: async (name, content, base, source) => {
      const id = await idOf(name);
      if (!id) {
        return create(name, content, source);
      }
      if (base === "none") {
        throw homeError(`A scene named "${name}" already exists`, 409, { remoteVersion: scenes.get(name)?.version ?? null, exists: true });
      }
      const saved = await json<{ version: string; changed: boolean }>(`${API}/${id}`, {
        method: "PUT",
        body: JSON.stringify({
          json: withoutKnownFiles(content, knownFiles.get(id)),
          batch: batchId(),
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
    },

    remove: async (name, base) => {
      const id = await idOf(name);
      if (!id) {
        return; // already gone
      }
      if (base) {
        await refresh();
        const now = scenes.get(name)?.version;
        if (now && now !== base) {
          throw homeError("The scene changed in the meantime", 409, { remoteVersion: now });
        }
      }
      await call(`${API}/${id}`, { method: "DELETE" });
      ids.delete(name);
      scenes.delete(name);
    },

    rename: async (from, to) => {
      const id = await needId(from);
      const renamed = await json<{ version: string }>(`${API}/${id}`, { method: "PATCH", body: JSON.stringify({ name: to }) });
      ids.delete(from);
      ids.set(to, id);
      const scene = scenes.get(from);
      scenes.delete(from);
      if (scene) {
        scenes.set(to, { ...scene, name: to, version: renamed.version });
      }
      return { version: renamed.version };
    },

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
    idOf,
    forget: (name) => {
      ids.delete(name);
      scenes.delete(name);
    },
  };
  return home;
};

export const cloudHome = cloudHomeOf();
