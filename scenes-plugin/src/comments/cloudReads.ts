// Unread comment threads of Kurviq cloud scenes, the same on every device
// (concept, "Comments: Unread"): the server keeps per account which threads
// were seen up to when (comment_reads). This browser's own marks (./ui.tsx,
// localStorage) stay; a thread opened here is sent to the server, and the
// open scene's marks from other devices are merged in when it opens.

export type CloudReadsDeps = {
  cloud: boolean;
  idOf: (name: string) => Promise<string | null>;
  reads: (sceneId: string) => Promise<Record<string, number>>;
  markRead: (sceneId: string, threads: Record<string, number>) => Promise<unknown>;
};

export const cloudReadsOf = (deps: CloudReadsDeps) => ({
  /** the threads seen on other devices for the scene `name` (empty: not a cloud scene, or not reachable) */
  pull: async (name: string | null): Promise<Record<string, number>> => {
    if (!deps.cloud || name === null) {
      return {};
    }
    const id = await deps.idOf(name).catch(() => null);
    return id ? deps.reads(id).catch(() => ({})) : {};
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
