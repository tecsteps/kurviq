// Kurviq: the agents the signed-in account allowed (one grant per approval,
// online/server/src/agents), and signing agents out on the server. The view:
// ./agentsUI.tsx. Its address (RESTful: reload, Back and links work):
//   ?dialog=agents       the account's agents: name, where it signs in from,
//                        when it was allowed and last used, "May work without
//                        an open tab" (Kurviq's server tab), "Sign out"
// "Sign out all agents" and "Turn agent access off" send this browser's key
// to the server first (POST /api/agents/revoke-key: works signed out and for
// every account that allowed agents here); the key is replaced only after the
// server confirmed. Offline: the old key is kept "to revoke" (localStorage)
// and sent again at every start until the server confirms.

import { createStore } from "../externalStore";

export type AgentGrant = {
  id: string;
  /** the name the agent gave itself when it registered (self-declared) */
  name: string;
  /** where it signs in from (its redirect address's host) */
  redirectHost: string | null;
  createdAt: string;
  lastUsed: string | null;
  /** allowed before grants existed: works with an open tab only, until allowed again */
  legacy: boolean;
  withoutTab: boolean;
  /** the switch may be turned on (else: reason) */
  canWithoutTab: boolean;
  reason?: string;
};

/** account: the signed-in account the agents are listed for (its email) */
export type AgentsList = { agents: AgentGrant[]; serverTab: "off" | "owner" | "on"; allowed: boolean; account?: string };

export const AGENTS_DIALOG = "agents";

/** the agents dialog is open at this address */
export const agentsOpenIn = (search: string) => new URLSearchParams(search).get("dialog") === AGENTS_DIALOG;

/** the address's query with the agents dialog open or closed; other dialogs close */
export const searchWithAgents = (search: string, open: boolean) => {
  const params = new URLSearchParams(search);
  params.delete("dialog");
  params.delete("view");
  params.delete("scene");
  if (open) {
    params.set("dialog", AGENTS_DIALOG);
  }
  const query = params.toString();
  return query ? `?${query}` : "";
};

/** a day, as the dialog shows it ("12 Dec 2026") */
export const dayText = (iso: string) => new Date(iso).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });

/** "just now", "5 min ago", "3 h ago", else the day */
export const lastUsedText = (iso: string | null, now: number) => {
  if (!iso) {
    return "never used";
  }
  const minutes = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000));
  if (minutes < 2) {
    return "used just now";
  }
  if (minutes < 60) {
    return `used ${minutes} min ago`;
  }
  return minutes < 24 * 60 ? `used ${Math.round(minutes / 60)} h ago` : `used ${dayText(iso)}`;
};

export class AgentsError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason: string | null = null,
  ) {
    super(message);
    this.name = "AgentsError";
  }
}

type Fetch = typeof fetch;

/** an answer that isn't the agents API's (an older server: the app's page, or nothing) */
const notUnderstood = () => new AgentsError("Kurviq's server can't do this yet. Try again later.", 501);

const isAgent = (value: unknown): value is AgentGrant =>
  !!value && typeof value === "object" && typeof (value as AgentGrant).id === "string" && typeof (value as AgentGrant).name === "string";

/** the list as the server answered it; anything else is refused (never shown half, never taken as done) */
export const agentsListOf = (body: unknown): AgentsList => {
  const list = body as Partial<AgentsList> | null;
  if (!list || typeof list !== "object" || !Array.isArray(list.agents)) {
    throw notUnderstood();
  }
  return {
    agents: list.agents.filter(isAgent),
    serverTab: list.serverTab ?? "off",
    allowed: list.allowed === true,
    ...(typeof list.account === "string" && list.account ? { account: list.account } : {}),
  };
};

const agentOf = (body: unknown): AgentGrant => {
  if (!isAgent(body)) {
    throw notUnderstood();
  }
  return body;
};

/** a revocation counts only when the server said how many it revoked */
const revokedOf = (body: unknown): { revoked: number } => {
  const revoked = (body as { revoked?: unknown } | null)?.revoked;
  if (typeof revoked !== "number") {
    throw notUnderstood();
  }
  return { revoked };
};

/** the agents API of Kurviq's server (same origin, the session cookie) */
export const agentsApi = (fetchImpl: Fetch = (...args) => fetch(...args)) => {
  const call = async (path: string, init: RequestInit = {}): Promise<unknown> => {
    let res: Response;
    try {
      res = await fetchImpl(path, {
        credentials: "same-origin",
        ...init,
        headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
      });
    } catch {
      throw new AgentsError("Kurviq's server can't be reached. Try again in a moment.", 0);
    }
    if (res.status === 204) {
      return undefined;
    }
    const body = (await res.json().catch(() => null)) as { error?: unknown; reason?: unknown } | null;
    if (!res.ok) {
      const error = typeof body?.error === "string" ? body.error : `Kurviq's server answered ${res.status}`;
      throw new AgentsError(error, res.status, typeof body?.reason === "string" ? body.reason : null);
    }
    return body;
  };
  return {
    list: async () => agentsListOf(await call("/api/agents")),
    setWithoutTab: async (id: string, withoutTab: boolean) =>
      agentOf(await call(`/api/agents/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ withoutTab }) })),
    signOut: async (id: string) => {
      await call(`/api/agents/${encodeURIComponent(id)}`, { method: "DELETE" });
    },
    /** every agent allowed with this browser's key is signed out (for every account); how many */
    revokeKey: async (key: string) => revokedOf(await call("/api/agents/revoke-key", { method: "POST", body: JSON.stringify({ key }) })),
  };
};

// -----------------------------------------------------------------------------
// keys still to revoke (the server couldn't be told yet)
// -----------------------------------------------------------------------------

export const TO_REVOKE_KEY = "kurviq-agent-keys-to-revoke";

/** at most this many old keys are kept (each one is sent at every start until the server confirmed) */
const MAX_TO_REVOKE = 20;

/** a browser key as made by ./pairing.ts (24 random bytes, base64url) */
const KEY_RE = /^[\w-]{32}$/;

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

export const readToRevoke = (storage: Storage): string[] => {
  try {
    const value = JSON.parse(storage.getItem(TO_REVOKE_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && KEY_RE.test(item)) : [];
  } catch {
    return [];
  }
};

const writeToRevoke = (storage: Storage, keys: string[]) => {
  try {
    if (keys.length) {
      storage.setItem(TO_REVOKE_KEY, JSON.stringify(keys.slice(-MAX_TO_REVOKE)));
    } else {
      storage.removeItem(TO_REVOKE_KEY);
    }
  } catch {}
};

/** what happens to this browser's key: a new one ("Sign out all agents"), or none ("Turn agent access off") */
export type CutOff = "new-key" | "no-key";

type PairingLike = { getKey: () => string | null; reset: () => void; remove: () => void };

/** a revocation the server refused for good (a malformed key: nothing to revoke): not kept */
const refusedForGood = (error: unknown) => error instanceof AgentsError && error.status === 400;

/**
 * Signing agents out on the server by this browser's key, and the keys still
 * to revoke. Built with its dependencies, so it can be tested.
 */
export const keyRevokerOf = ({ api, storage, pairing }: { api: Pick<ReturnType<typeof agentsApi>, "revokeKey">; storage: Storage; pairing: PairingLike }) => {
  const pending = createStore<string[]>(readToRevoke(storage));

  const keep = (key: string) => {
    const keys = [...readToRevoke(storage).filter((item) => item !== key), key];
    writeToRevoke(storage, keys);
    pending.set(readToRevoke(storage));
  };

  const drop = (key: string) => {
    writeToRevoke(storage, readToRevoke(storage).filter((item) => item !== key));
    pending.set(readToRevoke(storage));
  };

  const apply = (next: CutOff) => (next === "new-key" ? pairing.reset() : pairing.remove());

  /** the server signs out every agent of this key; true when it confirmed (or there was nothing to sign out) */
  const revoke = async (key: string) => {
    try {
      await api.revokeKey(key);
      return true;
    } catch (error) {
      return refusedForGood(error);
    }
  };

  return {
    pending,
    /**
     * "Sign out all agents" / "Turn agent access off": the server first, then
     * the key. done: false when the server couldn't be told (the old key is
     * kept to revoke, sent again at the next start; this browser's agents are
     * cut off at once all the same).
     */
    cutOff: async (next: CutOff): Promise<{ done: boolean }> => {
      const key = pairing.getKey();
      if (!key || (await revoke(key))) {
        apply(next);
        return { done: true };
      }
      keep(key);
      apply(next);
      return { done: false };
    },
    /** the keys still to revoke, sent again (at start, and from the dialog); how many are left */
    retry: async () => {
      for (const key of readToRevoke(storage)) {
        if (await revoke(key)) { // NOSONAR S9382: one after the other on purpose (few keys, each its own answer)
          drop(key);
        }
      }
      return readToRevoke(storage).length;
    },
  };
};
