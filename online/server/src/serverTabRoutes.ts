// The routes a server tab may use (specs/2026-12-12-server-tab-concept.md §2):
// one exact table, imported by the Worker (online/worker/cloud.ts, before it
// asks who the server tab is) and checked again here by the server for every
// request signed with kind "server" (./main.ts). Everything else is refused:
// "not for the server tab". Web APIs only (the Worker runs it too).
//
// Body rules the table can't see are the scene API's (./api.ts serverTabRules):
// a whole save names its base, a PATCH only renames, every write is the agent's.

/** a scene id as the scene API has it */
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** an image's file id (./scenesJson.ts FILE_ID_RE) */
const FILE = String.raw`[\w-]{1,100}`;

/** query parameters a route takes: name → the value's pattern; required ones must be there */
type Query = Record<string, { value: RegExp; required?: boolean }>;

type Route = { name: string; method: string; path: RegExp; query?: Query; webSocket?: boolean };

const VERSION = /^\d{1,15}$/;

export const SERVER_TAB_ROUTES: readonly Route[] = [
  { name: "me", method: "GET", path: /^\/api\/scenes\/me$/ },
  // the account's own scenes (not the trash: no ?trash)
  { name: "list", method: "GET", path: /^\/api\/scenes$/ },
  { name: "create", method: "POST", path: /^\/api\/scenes$/ },
  { name: "read", method: "GET", path: new RegExp(`^/api/scenes/${UUID}$`), query: { version: { value: VERSION } } },
  { name: "save", method: "PUT", path: new RegExp(`^/api/scenes/${UUID}$`) },
  // rename only (the body: ./api.ts), at a known version
  { name: "rename", method: "PATCH", path: new RegExp(`^/api/scenes/${UUID}$`), query: { base: { value: VERSION, required: true } } },
  // to the trash at a known version (never ?forever)
  { name: "trash", method: "DELETE", path: new RegExp(`^/api/scenes/${UUID}$`), query: { base: { value: VERSION, required: true } } },
  { name: "history", method: "GET", path: new RegExp(`^/api/scenes/${UUID}/history$`) },
  { name: "changes", method: "GET", path: new RegExp(`^/api/scenes/${UUID}/changes$`), query: { since: { value: VERSION } } },
  { name: "agent-version", method: "GET", path: new RegExp(`^/api/scenes/${UUID}/agent-version$`) },
  { name: "image", method: "GET", path: new RegExp(`^/api/scenes/${UUID}/files/${FILE}$`) },
  { name: "image-save", method: "PUT", path: new RegExp(`^/api/scenes/${UUID}/files/${FILE}$`) },
  // the Worker's Google Fonts endpoint (answered by the Worker itself, online/worker/fonts.ts)
  { name: "fonts", method: "GET", path: /^\/api\/fonts\/google$/, query: { family: { value: /^[\w .-]{1,60}$/, required: true } } },
  // the server tab's pairing socket (./agents/routes.ts)
  { name: "live", method: "GET", path: /^\/live\/server$/, webSocket: true },
];

const queryFits = (query: Query | undefined, search: URLSearchParams) => {
  const rules = query ?? {};
  const names = [...search.keys()];
  if (names.some((name) => !(name in rules)) || new Set(names).size !== names.length) {
    return false;
  }
  return Object.entries(rules).every(([name, rule]) => {
    const value = search.get(name);
    return value === null ? !rule.required : rule.value.test(value);
  });
};

/**
 * The route a server tab's request is, or null (refused): method, exact path,
 * the query's names and values, and whether it is a WebSocket upgrade.
 */
export const serverTabRoute = ({ method, path, search, webSocket = false }: { method: string; path: string; search: string | URLSearchParams; webSocket?: boolean }): string | null => {
  const params = typeof search === "string" ? new URLSearchParams(search) : search;
  const upper = method.toUpperCase();
  const route = SERVER_TAB_ROUTES.find((one) => one.method === upper && one.path.test(path));
  if (!route || (route.webSocket ?? false) !== webSocket || !queryFits(route.query, params)) {
    return null;
  }
  return route.name;
};

/** what a refused request of a server tab hears */
export const NOT_FOR_SERVER_TAB = "Not for the server tab";

/** the server tab's cookie: __Host-kqs on https (kurviq.com), kqs on a local http:// server (like __Host-kq / kq) */
export const serverTabCookieName = (origin: string) => (origin.startsWith("https:") ? "__Host-kqs" : "kqs");

/** a server tab's cookie value: 32 random bytes in base64url */
export const SERVER_TAB_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
