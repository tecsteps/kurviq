// Kurviq cloud scenes for the signed-in account? kurviq.com/api/scenes/me says
// (the Worker's flag CLOUD_SCENES: off, the owners only, or everyone). The
// answer is kept in this browser per account, so a tab knows its space
// (../spaces.ts, "c:<email>") at once when it starts; it is checked again on
// every sign-in and start, and the tab moves when it changed.

import { accountKey } from "../spaces";

/** the accounts (emails, lowercased) with cloud scenes on, as last seen here */
export const CLOUD_ACCOUNTS_KEY = "kurviq-cloud-accounts";

const read = (): string[] => {
  try {
    const value = JSON.parse(localStorage.getItem(CLOUD_ACCOUNTS_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
};

const write = (accounts: string[]) => {
  try {
    if (accounts.length) {
      localStorage.setItem(CLOUD_ACCOUNTS_KEY, JSON.stringify(accounts));
    } else {
      localStorage.removeItem(CLOUD_ACCOUNTS_KEY);
    }
  } catch {}
};

/** cloud scenes were on for this account when last checked here */
export const cloudKnownFor = (email: string | null | undefined) => !!email && read().includes(accountKey(email));

/** remember the answer for an account; true when it changed */
export const rememberCloud = (email: string, enabled: boolean) => {
  const key = accountKey(email);
  const accounts = read();
  if (accounts.includes(key) === enabled) {
    return false;
  }
  write(enabled ? [...accounts, key] : accounts.filter((account) => account !== key));
  return true;
};

/**
 * Ask the server whether cloud scenes are on for the signed-in account.
 * Null when it can't be told (offline, not deployed): the last answer stays.
 */
export const checkCloud = async (fetchImpl: typeof fetch = (...args) => fetch(...args)): Promise<{ email: string; enabled: boolean } | null> => {
  try {
    const res = await fetchImpl("/api/scenes/me", { credentials: "same-origin" });
    if (!res.ok) {
      return null;
    }
    const me = (await res.json()) as { signedIn?: boolean; enabled?: boolean; user?: { email?: string } };
    if (!me.signedIn) {
      return null;
    }
    return me.user?.email ? { email: me.user.email, enabled: me.enabled === true } : null;
  } catch {
    return null;
  }
};
