// What a server tab's page gets before its first document: the fixed URL, the
// session cookie, the localStorage seed and the service-worker block
// (specs/2026-12-12-server-tab-concept.md §4, §5). Pure helpers, no browser.

/** the app in server-tab mode, always from PUBLIC_ORIGIN (the caller can't choose a URL) */
export const tabUrl = (origin) => `${origin}/?server-tab=1`;

/** the server tab's cookie: `__Host-kqs` on https, `kqs` on plain http (local development), like `__Host-kq` / `kq` */
export const tabCookie = (origin, value) => {
  const secure = new URL(origin).protocol === "https:";
  return {
    name: secure ? "__Host-kqs" : "kqs",
    value,
    // a url (no domain): Chromium makes a host-only cookie, as __Host- requires
    url: `${origin}/`,
    path: "/",
    secure,
    httpOnly: true,
    sameSite: "Lax",
  };
};

/** an account's id in spaces, as scenes-plugin/src/spaces.ts `accountKey` */
const accountKey = (email) => email.trim().toLowerCase();

/** the localStorage entries the app's space bootstrap must find at module load */
export const seedEntries = (email) => {
  const account = accountKey(email);
  return [
    ["kurviq-own-space", `c:${account}`],
    ["kurviq-cloud-accounts", JSON.stringify([account])],
    ["kurviq-server-tab", "1"],
  ];
};

/**
 * Runs in the page before any of its scripts (evaluateOnNewDocument), in every
 * document of the tab's context: only on the app's origin it writes the seed, and
 * everywhere it makes service-worker registration fail (the app's precache would
 * otherwise download the whole app through Cloudflare on every start).
 * Self-contained: it is serialized into the page, so it uses only its arguments.
 * @param {string} origin PUBLIC_ORIGIN
 * @param {[string, string][]} entries from seedEntries
 */
export function seedPage(origin, entries) {
  try {
    const container = globalThis.ServiceWorkerContainer?.prototype;
    if (container) {
      Object.defineProperty(container, "register", {
        value: () => Promise.reject(new DOMException("No service worker in a server tab", "SecurityError")),
        configurable: false,
        writable: false,
      });
    }
  } catch {
    // a document without service workers (about:blank in some builds): nothing to block
  }
  if (globalThis.location?.origin !== origin) return;
  try {
    for (const [key, value] of entries) globalThis.localStorage.setItem(key, value);
  } catch {
    // storage refused: the app then finds no space and stops (it never connects)
  }
}

/** requests the tab aborts: the service worker's script and the registration helper VitePWA injects */
export const isBlockedRequest = (url, origin) => {
  try {
    const parsed = new URL(url);
    return parsed.origin === origin && (parsed.pathname === "/sw.js" || parsed.pathname === "/registerSW.js");
  } catch {
    return true;
  }
};
