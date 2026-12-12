// Kurviq: the server tab at run time (../serverTabMode.ts says whether this
// tab is one, synchronously at load). Its account comes from Kurviq's server:
// GET /api/scenes/me must answer serverTab: true for this tab's cloud space,
// else the mode stops for good and the tab never connects. Asked again
// whenever its agent socket closed (the server ends a server tab by dropping
// its session: the next answer says so and the tab stays quiet).

import { createStore } from "../externalStore";
import { serverTabIdentity } from "../serverTabMode";

import type { ServerTabUser } from "../serverTabMode";

export type ServerTabPhase = "checking" | "ready" | "stopped";

type Deps = {
  fetch: typeof fetch;
  /** the tab's space (../storage.ts currentSpace) */
  space: string;
  /** the account the connection state gets (null: none, the mode stopped) */
  adopt: (user: ServerTabUser | null) => void;
  /** open the agent socket (once the account is known) */
  connect: () => void;
  /** wait before asking again after a network failure */
  wait?: (ms: number) => Promise<void>;
};

/** after this many failed attempts in a row (offline, server errors) the start gives up: the browser service starts a new tab */
const START_ATTEMPTS = 6;

const defaultWait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** the server's answer for this tab: the account, why the mode stops, or null (could not be asked: offline, a server error) */
export const askServer = async (fetchImpl: typeof fetch, space: string) => {
  let res: Response;
  try {
    res = await fetchImpl("/api/scenes/me", { credentials: "same-origin", cache: "no-store" });
  } catch {
    return null;
  }
  if (res.status >= 500) {
    return null;
  }
  const me = res.ok ? await res.json().catch(() => null) : null;
  return serverTabIdentity(me, space);
};

/**
 * The server tab's lifecycle: start (ask the server, then connect), and
 * check (the socket closed: still a server tab?). Built with its
 * dependencies, so it can be tested.
 */
export const serverTabOf = (deps: Deps) => {
  const phase = createStore<ServerTabPhase>("checking");
  let reason: string | null = null;
  const wait = deps.wait ?? defaultWait;

  const stop = (why: string) => {
    reason = why;
    phase.set("stopped");
    deps.adopt(null);
    console.warn(`[kurviq] server tab stopped: ${why}`);
  };

  const run = async () => {
    let attempt = 0;
    while (phase.get() === "checking") {
      attempt++;
      const answer = await askServer(deps.fetch, deps.space); // NOSONAR S9382: retried in order on purpose (one question at a time, with a pause)
      if (answer && "stop" in answer) {
        stop(answer.stop);
        return;
      }
      if (answer) {
        deps.adopt(answer.user);
        phase.set("ready");
        deps.connect();
        return;
      }
      if (attempt >= START_ATTEMPTS) {
        stop("Kurviq's server could not be asked");
        return;
      }
      await wait(Math.min(10_000, 500 * 2 ** attempt)); // NOSONAR S9382: a pause between attempts on purpose
    }
  };

  /** one start, however often it is asked for (the editor hands out more than one API object at load) */
  let started: Promise<void> | null = null;
  const start = () => {
    started ??= run();
    return started;
  };

  /** the agent socket closed: still a server tab? (offline: yes, the socket is tried again) */
  const check = async () => {
    if (phase.get() !== "ready") {
      return;
    }
    const answer = await askServer(deps.fetch, deps.space);
    if (answer && "stop" in answer) {
      stop(answer.stop);
    }
  };

  return {
    phase,
    start,
    check,
    stop,
    /** why the mode stopped (null: it didn't) */
    reason: () => reason,
  };
};
