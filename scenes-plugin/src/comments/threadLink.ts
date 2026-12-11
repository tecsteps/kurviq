// The open comment thread's address (./ui.tsx): the page's own address with
// #comment=<thread>, the same as a link to the thread. Opening a thread puts
// it there, closing takes it away, so reload, Back and Forward work.

const THREAD_RE = /(?:^|[#&])comment=([\w-]+)/;

/** the thread an address's hash names (null: none) */
export const threadOfHash = (hash: string) => {
  const match = THREAD_RE.exec(hash);
  return match ? match[1] : null;
};

/** the hash with this thread (null: without one); its other parts stay */
export const hashWithThread = (hash: string, thread: string | null) => {
  const parts = hash
    .replace(/^#/, "")
    .split("&")
    .filter((part) => part !== "" && !part.startsWith("comment="));
  if (thread !== null) {
    parts.push(`comment=${encodeURIComponent(thread)}`);
  }
  return parts.length ? `#${parts.join("&")}` : "";
};

/**
 * How the address follows the open thread going from `from` to `to`: a new
 * history entry when a thread opens or closes, the entry replaced when
 * another thread takes its place or the thread closes with its scene
 * (quiet); null: the address names it already.
 */
export const threadUrlStep = (hash: string, from: string | null, to: string | null, quiet: boolean): { hash: string; mode: "push" | "replace" } | null => {
  if (threadOfHash(hash) === to) {
    return null;
  }
  return { hash: hashWithThread(hash, to), mode: quiet || (from !== null && to !== null) ? "replace" : "push" };
};
