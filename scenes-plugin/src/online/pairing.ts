// Kurviq: the agent pairing of this browser. A random key, made here and
// kept in localStorage, ties agents to this browser's open Kurviq tabs.
// Agents add https://kurviq.com/mcp and sign in: the user allows each one on
// Kurviq's approval page, which reads this key (see online/worker/oauth.ts).
// A new key ("Sign out all agents") cuts every agent off. The old way, the key
// in the agent's URL (https://kurviq.com/mcp/<key>), is refused.

import { createStore } from "../externalStore";
import { IS_SERVER_TAB } from "../serverTabMode";
import { accountKey, sharedCloudIdOf, spaceAccountOf } from "../spaces";
import { currentSpace } from "../storage";

import { API as DRIVE_API, connection, getToken, recheckConnection } from "./drive";

const KEY = "kurviq-agent-key";

const makeKey = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").split("=")[0]; // NOSONAR S7758: base64 encoding uses binary bytes, not Unicode code points
};

const read = () => {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
};

const keyStore = createStore<string | null>(read());

const write = (value: string | null) => {
  try {
    if (value) {
      localStorage.setItem(KEY, value);
    } else {
      localStorage.removeItem(KEY);
    }
  } catch {}
  keyStore.set(value);
};

/**
 * The account a tab's agent socket is for (null: no socket). The server
 * binds the socket to the account of the session it opened with
 * (online/server/src/agents/routes.ts tabAccountOf), so the socket is opened
 * again when the account changes (signed in, out, or as someone else).
 * Signed out ("") only while the app shows the signed-out scenes: a tab
 * showing an account's scenes (or a shared scene) whose sign-in expired, or
 * isn't known yet, is offered to no agent (one allowed signed out would
 * reach that account's canvas).
 */
export const linkAccount = (user: { sub?: string; email: string } | null | undefined, space: string): string | null => {
  if (user) {
    return user.sub || user.email;
  }
  return user === null && space === "" ? "" : null;
};

/**
 * The account the tab expects its socket to be for, as the upgrade names it
 * (`expect`): the Google account id (its email where none is known), or
 * "signed-out". The server refuses the socket when the session's account
 * disagrees (an expired or revoked sign-in the tab hasn't noticed yet).
 */
export const expectedAccount = (account: string) => account || "signed-out";

/**
 * Whether the canvas of a tab in `space` is the account's (`account`,
 * signed in as `email`): the signed-out scenes are the signed-out
 * account's, an account's own scenes only that account's ("shared": a
 * scene or folder someone shared, which the account may or may not reach:
 * asked, sharedAccess). An account signed in over another space's canvas
 * (the signed-out scenes, another account's) gets no agent: the tab moves
 * to its own space first.
 */
export const canvasOf = (account: string, email: string | null, space: string): boolean | "shared" => {
  if (account === "" || space === "") {
    return account === "" && space === "";
  }
  const own = spaceAccountOf(space);
  if (own !== null) {
    return !!email && own === accountKey(email);
  }
  return "shared";
};

/** the account signed in now may open the shared scene (or folder) of `space` (asked with its session, or its Drive access) */
const sharedAccess = async (space: string) => {
  const cloudId = sharedCloudIdOf(space);
  if (cloudId) {
    return (await fetch(`/api/scenes/${cloudId}/members`, { credentials: "same-origin" })).ok;
  }
  const token = await getToken();
  const fileId = encodeURIComponent(space.slice(2)); // "f:<file>", "d:<folder>"
  return !!token && (await fetch(`${DRIVE_API}/files/${fileId}?fields=id&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${token}` } })).ok;
};

/** a shared scene's access that couldn't be asked (offline): asked again after this long */
const ACCESS_RETRY_MS = 30_000;

/** the account the sign-in says (null: none, or not known yet) */
const accountOf = () => linkAccount(connection.getState().user, currentSpace);
/** the sign-in's account the link is being confirmed for */
let wanted: string | null = null;
/**
 * The account agents reach this tab for: the sign-in's, once the canvas is
 * confirmed to be that account's (canvasOf; a shared scene: it may open it).
 * null meanwhile: the link is suspended (no socket), so a changed account's
 * agent never reaches the canvas the previous account had open, nor a
 * shared scene the new one may not open.
 */
let account: string | null = null;
let confirming = 0;
const confirm = () => {
  const next = accountOf();
  const round = ++confirming;
  wanted = next;
  if (account !== null) {
    account = null;
    keyStore.notify();
  }
  const done = (ok: boolean) => {
    if (ok && round === confirming) {
      account = next;
      keyStore.notify();
    }
  };
  const mine = next === null ? false : canvasOf(next, connection.getState().user?.email ?? null, currentSpace);
  if (mine !== "shared") {
    done(mine);
    return;
  }
  sharedAccess(currentSpace).then(done, () =>
    setTimeout(() => {
      if (round === confirming) {
        confirm();
      }
    }, ACCESS_RETRY_MS),
  );
};
confirm();
connection.subscribe(() => {
  if (accountOf() !== wanted) {
    confirm();
  }
});

// another tab made or replaced the key
window.addEventListener("storage", (event) => {
  if (event.key === KEY) {
    keyStore.set(read());
  }
});

/**
 * The agent socket's address: /live/<key>?tab=…&expect=… for a user's tab,
 * /live/server for a server tab (its cookie says who it is: no key, no
 * expect). null: no socket (no key, or the account isn't confirmed).
 */
export const liveUrlOf = (origin: string, tab: string, key: string | null, linked: string | null, server: boolean) => {
  if (linked === null) {
    return null;
  }
  const base = origin.replace(/^http/, "ws");
  if (server) {
    return `${base}/live/server`;
  }
  return key ? `${base}/live/${key}?tab=${encodeURIComponent(tab)}&expect=${encodeURIComponent(expectedAccount(linked))}` : null;
};

export const pairing = {
  subscribe: keyStore.subscribe,
  getKey: keyStore.get,
  /** the key, made on first use */
  ensureKey: () => {
    if (!keyStore.get()) {
      write(makeKey());
    }
    return keyStore.get() as string;
  },
  /** a new link: agents with the old one lose access */
  reset: () => write(makeKey()),
  /** agents off: no key, tabs disconnect */
  remove: () => write(null),
  /** what agents add: they sign in there */
  mcpUrl: () => `${window.location.origin}/mcp`,
  /**
   * The key and the account a socket is for: a new one when either changes.
   * A server tab (../serverTabMode.ts) has no key: its session cookie is its
   * pairing (/live/server), once its account is known.
   */
  linkId: () => {
    if (IS_SERVER_TAB) {
      return account === null ? null : `server|${account}`;
    }
    const key = keyStore.get();
    return key && account !== null ? `${key}|${account}` : null;
  },
  /** a socket is wanted at all: agent access is on here (a key), or a server tab's account is known */
  canLink: () => (IS_SERVER_TAB ? account !== null : !!keyStore.get()),
  liveUrl: (tab: string) => liveUrlOf(window.location.origin, tab, IS_SERVER_TAB ? null : keyStore.get(), account, IS_SERVER_TAB),
  /**
   * The socket closed (refused, or lost): who is signed in is asked again
   * before the next attempt, so a sign-in that expired or was revoked
   * elsewhere changes the account (and the link) instead of being sent again.
   */
  refreshAccount: () => recheckConnection().then(() => undefined, () => undefined),
};
