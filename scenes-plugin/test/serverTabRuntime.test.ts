// Kurviq's server tab at run time (src/online/serverTab.ts) and its agent link
// (src/online/pairing.ts in server-tab mode): the account only from GET
// /api/scenes/me with serverTab: true, then the socket to /live/server (no
// key); without it the mode stops and the tab never connects; a closed socket
// asks the server again (ended: quiet for good, offline: tried again).
import { beforeAll, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let user: { email: string; sub?: string } | null | undefined;
  const store = new Map<string, string>();
  (globalThis as any).window = { addEventListener: () => {}, location: { origin: "https://kurviq.example" } };
  (globalThis as any).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  };
  return {
    space: "c:ann@example.test",
    connection: {
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getState: () => ({ user }),
    },
    setUser: (next: typeof user) => {
      user = next;
      listeners.forEach((listener) => listener());
    },
    rechecks: 0,
  };
});

vi.mock("../src/serverTabMode", async (importOriginal) => ({ ...(await importOriginal<typeof import("../src/serverTabMode")>()), IS_SERVER_TAB: true }));
vi.mock("../src/online/drive", () => ({
  API: "https://drive.example/v3",
  getToken: async () => null,
  connection: fake.connection,
  recheckConnection: async () => {
    fake.rechecks += 1;
  },
}));
vi.mock("../src/storage", () => ({
  get currentSpace() {
    return fake.space;
  },
}));

import { askServer, serverTabOf } from "../src/online/serverTab";

let pairing: typeof import("../src/online/pairing").pairing;
beforeAll(async () => {
  ({ pairing } = await import("../src/online/pairing"));
});

const SPACE = "c:ann@example.test";
const ME = { signedIn: true, enabled: true, consented: true, serverTab: true, user: { id: "u1", email: "ann@example.test", name: "Ann" } };

const answer = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

/** a server whose answers the test sets one by one (an Error: the request fails, offline) */
const server = (...answers: Array<Response | Error>) => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const next = answers.length > 1 ? answers.shift()! : answers[0];
    if (next instanceof Error) {
      throw next;
    }
    return next;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
};

const lifecycle = (fetchImpl: typeof fetch) => {
  const adopted: unknown[] = [];
  const connect = vi.fn();
  const waits: number[] = [];
  const tab = serverTabOf({
    fetch: fetchImpl,
    space: SPACE,
    adopt: (user) => {
      adopted.push(user);
      fake.setUser(user);
    },
    connect,
    wait: async (ms) => {
      waits.push(ms);
    },
  });
  return { tab, adopted, connect, waits };
};

describe("asking the server", () => {
  it("GET /api/scenes/me with the cookie, never from a cache", async () => {
    const { fetchImpl, calls } = server(answer(200, ME));
    expect(await askServer(fetchImpl, SPACE)).toEqual({ user: { email: "ann@example.test", name: "Ann", avatarUrl: null } });
    expect(calls[0].url).toBe("/api/scenes/me");
    expect(calls[0].init).toMatchObject({ credentials: "same-origin", cache: "no-store" });
  });

  it("offline or a server error: unknown (null); a refusal (401) or a user's session: stop", async () => {
    expect(await askServer(server(new Error("offline")).fetchImpl, SPACE)).toBeNull();
    expect(await askServer(server(answer(502, {})).fetchImpl, SPACE)).toBeNull();
    expect(await askServer(server(answer(401, { error: "signed out" })).fetchImpl, SPACE)).toEqual({ stop: "not a server tab" });
    expect(await askServer(server(answer(200, { ...ME, serverTab: undefined })).fetchImpl, SPACE)).toEqual({ stop: "not a server tab" });
  });
});

describe("the server tab starts only as a server tab", () => {
  it("a server-tab session: the account is set explicitly, then the socket goes to /live/server without a key", async () => {
    const { tab, adopted, connect } = lifecycle(server(answer(200, ME)).fetchImpl);
    expect(pairing.liveUrl("tab-1")).toBeNull(); // nothing before the server answered
    expect(pairing.canLink()).toBe(false);
    await tab.start();
    expect(tab.phase.get()).toBe("ready");
    expect(adopted).toEqual([{ email: "ann@example.test", name: "Ann", avatarUrl: null }]);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(pairing.getKey()).toBeNull();
    expect(pairing.canLink()).toBe(true);
    expect(pairing.liveUrl("tab-1")).toBe("wss://kurviq.example/live/server");
    expect(pairing.linkId()).toBe("server|ann@example.test");
  });

  it("asked to start twice (the editor's API objects at load): one question, one connect", async () => {
    const { fetchImpl, calls } = server(answer(200, ME));
    const { tab, connect } = lifecycle(fetchImpl);
    await Promise.all([tab.start(), tab.start()]);
    await tab.start();
    expect(calls).toHaveLength(1);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("without serverTab: true the mode stops and never connects", async () => {
    fake.setUser(undefined);
    const { tab, adopted, connect } = lifecycle(server(answer(200, { ...ME, serverTab: false })).fetchImpl);
    await tab.start();
    expect(tab.phase.get()).toBe("stopped");
    expect(tab.reason()).toBe("not a server tab");
    expect(adopted).toEqual([null]);
    expect(connect).not.toHaveBeenCalled();
    expect(pairing.liveUrl("tab-1")).toBeNull();
    expect(pairing.canLink()).toBe(false);
  });

  it("offline at first: asked again with a pause, then it starts", async () => {
    const { fetchImpl, calls } = server(new Error("offline"), answer(503, {}), answer(200, ME));
    const { tab, connect, waits } = lifecycle(fetchImpl);
    await tab.start();
    expect(calls).toHaveLength(3);
    expect(waits).toEqual([1000, 2000]);
    expect(tab.phase.get()).toBe("ready");
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("gives up after a few failed attempts (the browser service starts a new tab)", async () => {
    const { fetchImpl, calls } = server(new Error("offline"));
    const { tab, connect } = lifecycle(fetchImpl);
    await tab.start();
    expect(calls).toHaveLength(6);
    expect(tab.phase.get()).toBe("stopped");
    expect(connect).not.toHaveBeenCalled();
  });
});

describe("a closed socket: still a server tab?", () => {
  it("the server ended it: the account goes, no socket again", async () => {
    const { fetchImpl } = server(answer(200, ME), answer(401, { error: "no session" }));
    const { tab, adopted } = lifecycle(fetchImpl);
    await tab.start();
    expect(pairing.liveUrl("t")).not.toBeNull();
    await tab.check();
    expect(tab.phase.get()).toBe("stopped");
    expect(adopted.at(-1)).toBeNull();
    expect(pairing.liveUrl("t")).toBeNull();
    // stopped for good: no more questions
    await tab.check();
    expect(adopted).toHaveLength(2);
  });

  it("offline: it stays a server tab (the socket is tried again)", async () => {
    const { fetchImpl } = server(answer(200, ME), new Error("offline"));
    const { tab } = lifecycle(fetchImpl);
    await tab.start();
    await tab.check();
    expect(tab.phase.get()).toBe("ready");
    expect(pairing.liveUrl("t")).toBe("wss://kurviq.example/live/server");
    expect(fake.rechecks).toBe(0); // never the Google sign-in's /auth/token
  });
});
