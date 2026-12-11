// Unread comment threads of Kurviq cloud scenes, the same on every device
// (concept, "Comments: Unread"): the server keeps per account which threads
// were seen up to when (comment_reads). This browser's own marks (./ui.tsx,
// localStorage) stay; a thread opened here is sent to the server, and the
// open scene's marks from other devices are merged in when it opens. A
// thread never opened counts as unread since the account got the scene (the
// server's `since`), not since this browser keeps track: the same on a new
// device.

/** the threads seen (thread id → newest comment seen) and since when unread ones count (null: not kept) */
export type CloudReads = { threads: Record<string, number>; since: number | null };

const NONE: CloudReads = { threads: {}, since: null };

/** the server's answer (GET /api/scenes/<id>/reads) as CloudReads (an older server sends no `since`) */
export const readsAnswer = (body: { threads?: unknown; since?: unknown }): CloudReads => ({
  threads: body.threads && typeof body.threads === "object" ? (body.threads as Record<string, number>) : {},
  since: typeof body.since === "number" && Number.isFinite(body.since) ? body.since : null,
});

export type CloudReadsDeps = {
  cloud: boolean;
  idOf: (name: string) => Promise<string | null>;
  reads: (sceneId: string) => Promise<CloudReads>;
  markRead: (sceneId: string, threads: Record<string, number>) => Promise<unknown>;
};

export const cloudReadsOf = (deps: CloudReadsDeps) => ({
  /** the threads seen on other devices for the scene `name` (none: not a cloud scene, or not reachable) */
  pull: async (name: string | null): Promise<CloudReads> => {
    if (!deps.cloud || name === null) {
      return NONE;
    }
    const id = await deps.idOf(name).catch(() => null);
    return id ? deps.reads(id).catch(() => NONE) : NONE;
  },
  /** a thread of the scene `name` was opened here: seen up to `at` (its newest comment) */
  push: async (name: string | null, threadId: string, at: number) => {
    if (!deps.cloud || name === null) {
      return;
    }
    const id = await deps.idOf(name).catch(() => null);
    if (id) {
      await deps.markRead(id, { [threadId]: at }).catch(() => {});
    }
  },
});
