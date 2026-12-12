// The agents dialog's logic (src/online/agents.ts): its address (?dialog=agents),
// the agents API (contract 7: list, the "May work without an open tab" switch,
// sign out, revoke-key) and "Sign out all agents" / "Turn agent access off":
// the server is told first and the key changes after it confirmed; offline the
// old key is kept "to revoke", sent again at the next start, until confirmed.
import { describe, expect, it } from "vitest";

import { AgentsError, TO_REVOKE_KEY, agentsApi, agentsOpenIn, keyRevokerOf, lastUsedText, readToRevoke, searchWithAgents } from "../src/online/agents";

const answer = (status: number, body?: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => (body === undefined ? Promise.reject(new Error("no body")) : body) }) as unknown as Response;

const recorder = (respond: (url: string, init: RequestInit) => Response | Promise<Response>) => {
  const calls: Array<{ url: string; method: string; body: unknown; headers: Record<string, string> }> = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined, headers: (init.headers ?? {}) as Record<string, string> });
    return respond(url, init);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
};

const memoryStorage = () => {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
};

const KEY_A = "A".repeat(32);
const KEY_B = "b-_".repeat(10) + "bb";

/** this browser's key, as src/online/pairing.ts keeps it */
const fakePairing = (key: string | null) => {
  const log: string[] = [];
  let current = key;
  let made = 0;
  return {
    log,
    getKey: () => current,
    reset: () => {
      current = `new-key-${++made}`.padEnd(32, "x");
      log.push("reset");
    },
    remove: () => {
      current = null;
      log.push("remove");
    },
  };
};

describe("the agents dialog's address", () => {
  it("?dialog=agents opens it; opening closes other dialogs and keeps the rest", () => {
    expect(agentsOpenIn("?dialog=agents")).toBe(true);
    expect(agentsOpenIn("?dialog=settings")).toBe(false);
    expect(agentsOpenIn("")).toBe(false);
    expect(searchWithAgents("?dialog=trash&scene=x&present", true)).toBe("?present=&dialog=agents");
    expect(searchWithAgents("?dialog=agents", false)).toBe("");
    expect(searchWithAgents("?dialog=agents&q=1", false)).toBe("?q=1");
  });

  it("last used: never, just now, minutes, hours, then the day", () => {
    const now = Date.parse("2026-12-12T12:00:00Z");
    expect(lastUsedText(null, now)).toBe("never used");
    expect(lastUsedText("2026-12-12T11:59:30Z", now)).toBe("used just now");
    expect(lastUsedText("2026-12-12T11:40:00Z", now)).toBe("used 20 min ago");
    expect(lastUsedText("2026-12-12T09:00:00Z", now)).toBe("used 3 h ago");
    expect(lastUsedText("2026-12-01T09:00:00Z", now)).toMatch(/^used .*2026/);
  });
});

describe("the agents API", () => {
  const agent = { id: "g1", name: "Claude", redirectHost: "claude.ai", createdAt: "2026-12-12T10:00:00Z", lastUsed: null, legacy: false, withoutTab: true, canWithoutTab: true };

  it("lists, switches, signs out and revokes a key, same origin with JSON", async () => {
    const { fetchImpl, calls } = recorder((url, init) => {
      if (init.method === "PATCH") return answer(200, agent);
      if (init.method === "DELETE") return answer(204);
      if (url.endsWith("/revoke-key")) return answer(200, { revoked: 3 });
      return answer(200, { agents: [agent], serverTab: "owner", allowed: true });
    });
    const api = agentsApi(fetchImpl);
    expect(await api.list()).toEqual({ agents: [agent], serverTab: "owner", allowed: true });
    expect(await api.setWithoutTab("g1", true)).toEqual(agent);
    expect(await api.signOut("g/1")).toBeUndefined();
    expect(await api.revokeKey(KEY_A)).toEqual({ revoked: 3 });
    expect(calls.map(({ url, method, body }) => [method, url, body])).toEqual([
      ["GET", "/api/agents", undefined],
      ["PATCH", "/api/agents/g1", { withoutTab: true }],
      ["DELETE", "/api/agents/g%2F1", undefined],
      ["POST", "/api/agents/revoke-key", { key: KEY_A }],
    ]);
    expect(calls[1].headers["Content-Type"]).toBe("application/json");
  });

  it("a refused switch carries the server's reason; offline says so", async () => {
    const refused = agentsApi(recorder(() => answer(409, { error: "Not allowed.", reason: "Allow this agent again first." })).fetchImpl);
    const error = await refused.setWithoutTab("g1", true).catch((caught) => caught);
    expect(error).toBeInstanceOf(AgentsError);
    expect(error).toMatchObject({ status: 409, message: "Not allowed.", reason: "Allow this agent again first." });
    const offline = agentsApi((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    await expect(offline.list()).rejects.toMatchObject({ status: 0, message: /can't be reached/ });
    const noBody = agentsApi(recorder(() => answer(500)).fetchImpl);
    await expect(noBody.list()).rejects.toMatchObject({ status: 500, message: "Kurviq's server answered 500" });
  });
});

describe("answers that aren't the agents API's (an older server answers with the app's page)", () => {
  const page = { ok: true, status: 200, json: async () => Promise.reject(new SyntaxError("Unexpected token <")) } as unknown as Response;

  it("the list, a switch and a revocation are refused, never shown half or taken as done", async () => {
    const api = agentsApi((async () => page) as unknown as typeof fetch);
    await expect(api.list()).rejects.toMatchObject({ status: 501 });
    await expect(api.setWithoutTab("g1", true)).rejects.toMatchObject({ status: 501 });
    await expect(api.revokeKey(KEY_A)).rejects.toMatchObject({ status: 501 });
    const odd = agentsApi(recorder(() => answer(200, { agents: "nope", revoked: "3" })).fetchImpl);
    await expect(odd.list()).rejects.toMatchObject({ status: 501 });
    await expect(odd.revokeKey(KEY_A)).rejects.toMatchObject({ status: 501 });
  });

  it("an older server: the key is kept to revoke", async () => {
    const storage = memoryStorage();
    const revoker = keyRevokerOf({ api: agentsApi((async () => page) as unknown as typeof fetch), storage, pairing: fakePairing(KEY_A) });
    expect(await revoker.cutOff("new-key")).toEqual({ done: false });
    expect(readToRevoke(storage)).toEqual([KEY_A]);
  });

  it("list rows without an id or name are left out; missing fields get safe defaults", async () => {
    const api = agentsApi(recorder(() => answer(200, { agents: [{ id: "g1", name: "A" }, { name: "no id" }, null] })).fetchImpl);
    expect(await api.list()).toEqual({ agents: [{ id: "g1", name: "A" }], serverTab: "off", allowed: false });
    const withAccount = agentsApi(recorder(() => answer(200, { agents: [], serverTab: "on", allowed: true, account: "ann@example.test" })).fetchImpl);
    expect(await withAccount.list()).toEqual({ agents: [], serverTab: "on", allowed: true, account: "ann@example.test" });
  });
});

describe("Sign out all agents / Turn agent access off", () => {
  it("tells the server first, then makes a new key (or removes it)", async () => {
    const storage = memoryStorage();
    const pairing = fakePairing(KEY_A);
    const order: string[] = [];
    const revoker = keyRevokerOf({
      api: {
        revokeKey: async (key) => {
          order.push(`revoke ${key}`);
          expect(pairing.getKey()).toBe(KEY_A); // still the old key while the server is asked
          return { revoked: 2 };
        },
      },
      storage,
      pairing,
    });
    expect(await revoker.cutOff("new-key")).toEqual({ done: true });
    expect(order).toEqual([`revoke ${KEY_A}`]);
    expect(pairing.log).toEqual(["reset"]);
    expect(readToRevoke(storage)).toEqual([]);

    const off = fakePairing(KEY_B);
    const revoker2 = keyRevokerOf({ api: { revokeKey: async () => ({ revoked: 0 }) }, storage, pairing: off });
    expect(await revoker2.cutOff("no-key")).toEqual({ done: true });
    expect(off.log).toEqual(["remove"]);
    expect(off.getKey()).toBeNull();
  });

  it("no key yet: nothing to tell the server", async () => {
    const pairing = fakePairing(null);
    let asked = 0;
    const revoker = keyRevokerOf({ api: { revokeKey: async () => ({ revoked: asked++ }) }, storage: memoryStorage(), pairing });
    expect(await revoker.cutOff("new-key")).toEqual({ done: true });
    expect(asked).toBe(0);
    expect(pairing.log).toEqual(["reset"]);
  });

  it("offline: the old key is kept to revoke (not done yet), the next start sends it again until confirmed", async () => {
    const storage = memoryStorage();
    const pairing = fakePairing(KEY_A);
    let online = false;
    const sent: string[] = [];
    const api = {
      revokeKey: async (key: string) => {
        sent.push(key);
        if (!online) {
          throw new AgentsError("Kurviq's server can't be reached.", 0);
        }
        return { revoked: 1 };
      },
    };
    const revoker = keyRevokerOf({ api, storage, pairing });
    expect(await revoker.cutOff("new-key")).toEqual({ done: false });
    expect(pairing.log).toEqual(["reset"]); // this browser's agents are cut off at once all the same
    expect(JSON.parse(storage.values.get(TO_REVOKE_KEY)!)).toEqual([KEY_A]);
    expect(revoker.pending.get()).toEqual([KEY_A]);

    // the next start (a new page: read from storage), still offline: kept
    const atStart = keyRevokerOf({ api, storage, pairing });
    expect(atStart.pending.get()).toEqual([KEY_A]);
    expect(await atStart.retry()).toBe(1);
    expect(readToRevoke(storage)).toEqual([KEY_A]);

    // online again: confirmed, gone
    online = true;
    expect(await atStart.retry()).toBe(0);
    expect(atStart.pending.get()).toEqual([]);
    expect(storage.values.has(TO_REVOKE_KEY)).toBe(false);
    expect(sent).toEqual([KEY_A, KEY_A, KEY_A]);
  });

  it("a key the server refuses as malformed (400) is not kept; a server error (5xx) is", async () => {
    const storage = memoryStorage();
    const malformed = keyRevokerOf({
      api: {
        revokeKey: async () => {
          throw new AgentsError("bad key", 400);
        },
      },
      storage,
      pairing: fakePairing(KEY_A),
    });
    expect(await malformed.cutOff("new-key")).toEqual({ done: true });
    expect(readToRevoke(storage)).toEqual([]);
    const failing = keyRevokerOf({
      api: {
        revokeKey: async () => {
          throw new AgentsError("oops", 503);
        },
      },
      storage,
      pairing: fakePairing(KEY_B),
    });
    expect(await failing.cutOff("no-key")).toEqual({ done: false });
    expect(readToRevoke(storage)).toEqual([KEY_B]);
  });

  it("keeps at most 20 keys, each once; ignores what isn't a key", async () => {
    const storage = memoryStorage();
    storage.setItem(TO_REVOKE_KEY, JSON.stringify(["short", 5, KEY_A]));
    expect(readToRevoke(storage)).toEqual([KEY_A]);
    storage.setItem(TO_REVOKE_KEY, "{not json");
    expect(readToRevoke(storage)).toEqual([]);
    const fail = { revokeKey: async () => Promise.reject(new AgentsError("offline", 0)) };
    for (let i = 0; i < 25; i++) {
      const key = `k${String(i).padStart(2, "0")}`.padEnd(32, "z");
      await keyRevokerOf({ api: fail, storage, pairing: fakePairing(key) }).cutOff("new-key"); // NOSONAR S9382: in order on purpose
    }
    await keyRevokerOf({ api: fail, storage, pairing: fakePairing("k24".padEnd(32, "z")) }).cutOff("new-key");
    const kept = readToRevoke(storage);
    expect(kept).toHaveLength(20);
    expect(new Set(kept).size).toBe(20);
    expect(kept.at(-1)).toBe("k24".padEnd(32, "z"));
  });
});
