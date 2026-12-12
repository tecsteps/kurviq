// The agent link of a tab (scenes-plugin/src/online/pairing.ts): the server
// binds a tab's agent socket to the account of the session it opened with,
// so the tab opens it again when its sign-in changes (signed in, out, or as
// another account): linkId changes and the subscribers hear it. The link is
// only for an account whose canvas the tab shows (its own scenes, the
// signed-out ones signed out, a shared scene it may open): suspended until
// that is confirmed (round 4, A3#1).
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
    /** the tab's space (storage.currentSpace) */
    space: "",
    /** the shared scenes the account signed in may open (by the space's id) */
    reachable: new Set<string>(),
    /** shared-scene checks fail (offline) */
    offline: false,
    connection: {
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getState: () => ({ user }),
    },
    /** what the server says on the next check (undefined: no change) */
    nextCheck: undefined as typeof user,
    rechecks: 0,
    signIn: (next: typeof user) => {
      user = next;
      listeners.forEach((listener) => listener());
    },
  };
});

vi.mock("../src/online/drive", () => ({
  API: "https://drive.example/v3",
  getToken: async () => "token",
  connection: fake.connection,
  recheckConnection: async () => {
    fake.rechecks += 1;
    if (fake.nextCheck !== undefined) {
      fake.signIn(fake.nextCheck);
    }
  },
}));
vi.mock("../src/storage", () => ({
  get currentSpace() {
    return fake.space;
  },
}));

(globalThis as any).fetch = async (url: string) => {
  if (fake.offline) {
    throw new Error("offline");
  }
  const id = /\/api\/scenes\/([^/]+)\/members$/.exec(url)?.[1] ?? /\/files\/([^?]+)/.exec(url)?.[1];
  return { ok: !!id && fake.reachable.has(id) };
};

let pairing: typeof import("../src/online/pairing").pairing;
let linkAccount: typeof import("../src/online/pairing").linkAccount;
let canvasOf: typeof import("../src/online/pairing").canvasOf;
let liveUrlOf: typeof import("../src/online/pairing").liveUrlOf;

beforeAll(async () => {
  ({ pairing, linkAccount, canvasOf, liveUrlOf } = await import("../src/online/pairing"));
});

describe("the agent socket's address", () => {
  it("a user's tab: /live/<key> with its tab and the account it expects", () => {
    expect(liveUrlOf("https://kurviq.example", "tab 1", "k".repeat(32), "sub-a", false)).toBe(`wss://kurviq.example/live/${"k".repeat(32)}?tab=tab%201&expect=sub-a`);
    expect(liveUrlOf("http://localhost:8790", "t", "key", "", false)).toBe("ws://localhost:8790/live/key?tab=t&expect=signed-out");
    expect(liveUrlOf("https://kurviq.example", "t", null, "sub-a", false)).toBeNull();
    expect(liveUrlOf("https://kurviq.example", "t", "key", null, false)).toBeNull();
  });

  it("a server tab: /live/server (no key, no expect: its cookie says who it is), once its account is known", () => {
    expect(liveUrlOf("https://kurviq.example", "t", null, "a@example.com", true)).toBe("wss://kurviq.example/live/server");
    expect(liveUrlOf("https://kurviq.example", "t", "key", "a@example.com", true)).toBe("wss://kurviq.example/live/server");
    expect(liveUrlOf("https://kurviq.example", "t", null, null, true)).toBeNull();
  });

  it("a user's tab wants a socket only with a key", () => {
    pairing.remove();
    expect(pairing.canLink()).toBe(false);
    pairing.ensureKey();
    expect(pairing.canLink()).toBe(true);
  });
});

/** the account the socket's URL says the tab expects */
const expectOf = (url: string | null) => (url ? new URL(url).searchParams.get("expect") : null);

describe("the agent link follows the tab's sign-in", () => {
  it("has no link without a key", () => {
    expect(pairing.linkId()).toBeNull();
  });

  it("changes when the account changes, and only then", () => {
    pairing.ensureKey();
    const heard = vi.fn();
    const stop = pairing.subscribe(heard);
    // the sign-in not known yet: no link (the tab may turn out to be an account's)
    expect(pairing.linkId()).toBeNull();
    fake.signIn(null);
    const signedOut = pairing.linkId();
    expect(signedOut).not.toBeNull();
    expect(heard).toHaveBeenCalledTimes(1);
    heard.mockClear();
    // signed in over the signed-out scenes: no agent until the tab shows the account's own scenes
    fake.signIn({ email: "a@example.com", sub: "sub-a" });
    expect(pairing.linkId()).toBeNull();
    expect(heard).toHaveBeenCalledTimes(1);
    stop();
    fake.signIn(null);
    expect(pairing.linkId()).toBe(signedOut);
  });

  it("in an account's own scenes: that account's link at once; another account signed in there gets none", () => {
    pairing.ensureKey();
    fake.space = "c:a@example.com";
    fake.signIn({ email: "a@example.com", sub: "sub-a" });
    const ofA = pairing.linkId();
    expect(ofA).toContain("sub-a");
    const heard = vi.fn();
    const stop = pairing.subscribe(heard);
    // the same account checked again: no new link
    fake.signIn({ email: "a@example.com", sub: "sub-a" });
    expect(heard).not.toHaveBeenCalled();
    // B signs in (another tab): A's canvas is still on screen, B's agent never reaches it
    fake.signIn({ email: "b@example.com", sub: "sub-b" });
    expect(pairing.linkId()).toBeNull();
    expect(pairing.liveUrl("tab-1")).toBeNull();
    expect(heard).toHaveBeenCalledTimes(1);
    stop();
    fake.space = "";
  });

  it("a shared scene: suspended on an account change, back once the new account may open it; one it may not stays unreachable", async () => {
    pairing.ensureKey();
    const scene = "00000000-0000-0000-0000-000000000001";
    fake.space = `k:${scene}`;
    fake.reachable = new Set([scene]);
    fake.signIn({ email: "a@example.com", sub: "sub-a" });
    expect(pairing.linkId()).toBeNull(); // not confirmed yet
    await vi.waitFor(() => expect(pairing.linkId()).toContain("sub-a"));
    // B signs in elsewhere; B may not open A's shared scene, which stays on screen read only
    fake.reachable = new Set();
    fake.signIn({ email: "b@example.com", sub: "sub-b" });
    expect(pairing.linkId()).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pairing.linkId()).toBeNull();
    expect(pairing.liveUrl("tab-1")).toBeNull();
    // C may open it: linked once that is confirmed
    fake.reachable = new Set([scene]);
    fake.signIn({ email: "c@example.com", sub: "sub-c" });
    expect(pairing.linkId()).toBeNull();
    await vi.waitFor(() => expect(pairing.linkId()).toContain("sub-c"));
    fake.space = "";
    fake.reachable = new Set();
  });

  it("decides the canvas' account from the space", () => {
    expect(canvasOf("", null, "")).toBe(true);
    expect(canvasOf("sub-a", "a@example.com", "")).toBe(false);
    expect(canvasOf("sub-a", "a@example.com", "c:a@example.com")).toBe(true);
    expect(canvasOf("sub-a", "A@Example.com", "a:a@example.com")).toBe(true);
    expect(canvasOf("sub-b", "b@example.com", "c:a@example.com")).toBe(false);
    expect(canvasOf("", null, "c:a@example.com")).toBe(false);
    expect(canvasOf("sub-a", "a@example.com", "k:00000000-0000-0000-0000-000000000001")).toBe("shared");
    expect(canvasOf("sub-a", "a@example.com", "f:abcdefghijkl")).toBe("shared");
  });
});

describe("a tab is offered to agents allowed signed out only where it shows the signed-out scenes", () => {
  it("signed in: the account; signed out: only in the signed-out space; not known yet: none", () => {
    expect(linkAccount({ email: "a@example.com", sub: "sub-a" }, "c:a@example.com")).toBe("sub-a");
    expect(linkAccount({ email: "a@example.com" }, "")).toBe("a@example.com");
    expect(linkAccount(null, "")).toBe("");
    expect(linkAccount(undefined, "")).toBeNull();
    // the sign-in expired while an account's scenes (or a shared cloud scene) are on screen: no agent link at all
    expect(linkAccount(null, "c:a@example.com")).toBeNull();
    expect(linkAccount(null, "a:a@example.com")).toBeNull();
    expect(linkAccount(null, "k:00000000-0000-0000-0000-000000000001")).toBeNull();
  });
});

describe("the socket names the account the tab expects, and a closed socket asks again who is signed in", () => {
  it("names the account, or signed-out; no socket while it is not known", () => {
    pairing.ensureKey();
    fake.signIn(undefined);
    expect(pairing.liveUrl("tab-1")).toBeNull();
    fake.space = "c:a@example.com";
    fake.signIn({ email: "a@example.com", sub: "sub-a" });
    expect(expectOf(pairing.liveUrl("tab-1"))).toBe("sub-a");
    fake.space = "c:b@example.com";
    fake.signIn({ email: "b@example.com" });
    expect(expectOf(pairing.liveUrl("tab-1"))).toBe("b@example.com");
    fake.space = "";
    fake.signIn(null);
    expect(expectOf(pairing.liveUrl("tab-1"))).toBe("signed-out");
  });

  it("a session that ended elsewhere: the refresh after the refused socket drops the account's link (no stale account sent again)", async () => {
    pairing.ensureKey();
    fake.space = "c:a@example.com";
    fake.signIn({ email: "a@example.com", sub: "sub-a" });
    const before = pairing.linkId();
    const heard = vi.fn();
    const stop = pairing.subscribe(heard);
    fake.nextCheck = null; // the server: signed out (in the signed-out space here)
    const rechecks = fake.rechecks;
    await pairing.refreshAccount();
    expect(fake.rechecks).toBe(rechecks + 1);
    expect(heard).toHaveBeenCalled();
    expect(pairing.linkId()).not.toBe(before);
    // signed out over an account's scenes: no link at all
    expect(pairing.liveUrl("tab-1")).toBeNull();
    stop();
    fake.nextCheck = undefined;
    fake.space = "";
  });
});
