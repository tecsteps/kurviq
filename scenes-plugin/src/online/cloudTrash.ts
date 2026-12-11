// The trash of Kurviq cloud: scenes the owner deleted stay there for 30 days
// (the server deletes them for good after that, online/server/src/retention.ts)
// and can be restored or deleted for good before. The view: ./trashUI.tsx.
//
// Addresses (RESTful: reload, Back and links work):
//   ?dialog=trash               the scenes in the trash
//   ?dialog=trash&scene=<id>    "Delete forever" of one of them, to confirm

/** a scene in the trash, as GET /api/scenes?trash=1 lists it */
export type TrashedScene = {
  id: string;
  name: string;
  updatedAt: string;
  trashedAt: string;
  /** when the server deletes it for good */
  deleteAt: string;
};

export const TRASH_DIALOG = "trash";

/** what the address shows: the trash (scene: the one whose deletion is being confirmed), or null (closed) */
export const trashViewOf = (search: string): { scene: string | null } | null => {
  const params = new URLSearchParams(search);
  if (params.get("dialog") !== TRASH_DIALOG) {
    return null;
  }
  return { scene: params.get("scene") || null };
};

/** the address's query with the trash open (scene: its "Delete forever"), or closed (null); other dialogs close */
export const searchWithTrash = (search: string, view: { scene: string | null } | null) => {
  const params = new URLSearchParams(search);
  params.delete("dialog");
  params.delete("view");
  params.delete("scene");
  if (view) {
    params.set("dialog", TRASH_DIALOG);
    if (view.scene) {
      params.set("scene", view.scene);
    }
  }
  const query = params.toString();
  return query ? `?${query}` : "";
};

/** "in 12 days", "tomorrow", "today" (the server deletes it within the hour after) */
export const deletedInText = (deleteAt: string, now: number) => {
  const days = Math.ceil((new Date(deleteAt).getTime() - now) / 86_400_000);
  if (days <= 0) {
    return "today";
  }
  return days === 1 ? "tomorrow" : `in ${days} days`;
};

export class TrashError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** the trash's API, as the tab's space's account (the Worker refuses a request for another account than the one signed in) */
export const trashApi = (account: () => string | null, fetchImpl: typeof fetch = (...args) => fetch(...args)) => {
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const owner = account();
    const headers: Record<string, string> = owner ? { "X-Kurviq-Account": owner } : {};
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    let res: Response;
    try {
      res = await fetchImpl(path, { method, credentials: "same-origin", headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new TrashError("Kurviq's server can't be reached: try again when you are online", 0);
    }
    const answer = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (!res.ok) {
      throw new TrashError(typeof answer.error === "string" ? answer.error : `Kurviq's server answered ${res.status}`, res.status);
    }
    return answer as T;
  };
  return {
    /** the scenes in the trash, most recently trashed first */
    list: async () => (await call<{ scenes: TrashedScene[] }>("GET", "/api/scenes?trash=1")).scenes.filter((scene) => !!scene.trashedAt),
    /** back among the scenes (409: a scene of that name exists now) */
    restore: (id: string) => call<{ name?: string }>("PATCH", `/api/scenes/${encodeURIComponent(id)}`, { trashed: false }),
    /** deleted for good: drawing, comments and history */
    deleteForever: (id: string) => call<{ ok: boolean }>("DELETE", `/api/scenes/${encodeURIComponent(id)}?forever=1`),
  };
};
