// Kurviq: the server tab (specs/2026-12-12-server-tab-concept.md §4). Kurviq's
// server opens the app in a headless browser (online/tabs) when an agent the
// user allowed to "work without an open tab" needs one: /?server-tab=1, with
// the account's own cloud space seeded into localStorage before the first
// document. The mode is switched on synchronously at load and only removes
// things: no Drive, no sync, no router, no banners or dialogs, no WebMCP, no
// live rooms or presence, no last scene kept. Who it works for comes from the
// server (GET /api/scenes/me must say serverTab: true, ./online/serverTab.ts);
// anything else stops the mode and the tab never connects.
// Pure helpers (no storage, no network), so they can be tested.

import { accountKey, isCloudSpace, spaceAccountOf } from "./spaces";

/** set by the browser service before the first document (the URL's ?server-tab=1 says the same) */
export const SERVER_TAB_KEY = "kurviq-server-tab";

/** the page asks for server-tab mode: ?server-tab=1, or the browser service's localStorage seed */
export const serverTabRequested = (search: string, read: (key: string) => string | null) => {
  if (new URLSearchParams(search).get("server-tab") === "1") {
    return true;
  }
  try {
    return read(SERVER_TAB_KEY) === "1";
  } catch {
    return false;
  }
};

/** this tab is a server tab (kurviq.com builds only; decided once, at load) */
export const IS_SERVER_TAB =
  import.meta.env?.VITE_APP_SCENES_TARGET === "online" &&
  typeof window !== "undefined" &&
  serverTabRequested(window.location.search, (key) => window.localStorage.getItem(key));

export type ServerTabUser = { email: string; name: string | null; avatarUrl: string | null; sub?: string };

/**
 * Whom the server tab works for, from GET /api/scenes/me and the seeded
 * space: the account, or why the mode stops. Only a server-tab session
 * (serverTab: true) of an account with Kurviq cloud on and agreed to, whose
 * own cloud space ("c:<email>") the tab shows.
 */
type MeUser = { email?: unknown; name?: unknown; sub?: unknown; avatarUrl?: unknown };
type MeAnswer = { signedIn?: unknown; serverTab?: unknown; enabled?: unknown; consented?: unknown; user?: MeUser | null };

const textOr = (value: unknown) => (typeof value === "string" ? value : null);

/** the account's own cloud space ("c:<email>") is the tab's */
const inOwnCloudSpace = (space: string, email: string) => {
  const own = spaceAccountOf(space);
  return space.startsWith("c:") && isCloudSpace(space) && !!own && accountKey(own) === accountKey(email);
};

const userOf = (user: MeUser, email: string): ServerTabUser => {
  const sub = textOr(user.sub);
  return { email, name: textOr(user.name), avatarUrl: textOr(user.avatarUrl), ...(sub ? { sub } : {}) };
};

/** why the answer is not a server tab's of a cloud account (null: it is) */
const answerProblem = (answer: MeAnswer, email: string) => {
  if (answer.signedIn !== true || answer.serverTab !== true) {
    return "not a server tab";
  }
  if (!email) {
    return "no account";
  }
  return answer.enabled === true && answer.consented === true ? null : "Kurviq cloud is not on for the account";
};

/**
 * Whom the server tab works for, from GET /api/scenes/me and the seeded
 * space: the account, or why the mode stops. Only a server-tab session
 * (serverTab: true) of an account with Kurviq cloud on and agreed to, whose
 * own cloud space ("c:<email>") the tab shows.
 */
export const serverTabIdentity = (me: unknown, space: string): { user: ServerTabUser } | { stop: string } => {
  const answer = (me && typeof me === "object" ? me : {}) as MeAnswer;
  const user = answer.user && typeof answer.user === "object" ? answer.user : {};
  const email = textOr(user.email) ?? "";
  const problem = answerProblem(answer, email);
  if (problem) {
    return { stop: problem };
  }
  if (!inOwnCloudSpace(space, email)) {
    return { stop: "the tab is not in the account's cloud space" };
  }
  return { user: userOf(user, email) };
};

// -----------------------------------------------------------------------------
// what agents may do through a server tab (the last line: the tools and the hub refuse first)
// -----------------------------------------------------------------------------

const NEEDS_TAB = "needs the user's open Kurviq tab (they have none open; you work on Kurviq's server on their own cloud scenes)";

/** commands a server tab runs (all by scene name, or without a scene) */
const ALLOWED = new Set([
  "status",
  "ping",
  "flush",
  "http",
  "scene-edit",
  "render",
  "convert",
  "deck-check",
  "measure",
  "slides-html",
  "upload",
  "upload-payload",
  "payload",
  "add-font",
  "checkpoint-save",
  "checkpoint-load",
]);

/** why a command type is refused (the commands a server tab never runs) */
const REFUSED: Record<string, string> = {
  open: `Opening a scene in the app ${NEEDS_TAB}.`,
  create: `Opening a scene in the app ${NEEDS_TAB}.`,
  save: `Saving the open scene ${NEEDS_TAB}: there is no open scene here. Work by name (read_scene, edit_scene).`,
  read: "There is no open scene here: work by name (read_scene, edit_scene).",
  edit: "There is no open scene here: work by name (read_scene, edit_scene).",
  preview: "There is no open scene here to show a preview in.",
  "local-only": `Local-only scenes ${NEEDS_TAB}.`,
  "local-read": `Local-only scenes ${NEEDS_TAB}.`,
  "local-edit": `Local-only scenes ${NEEDS_TAB}.`,
  "local-save": `Local-only scenes ${NEEDS_TAB}.`,
  "short-link": `short_link ${NEEDS_TAB}.`,
  "conflict-info": `Sync conflicts ${NEEDS_TAB}.`,
  "conflict-resolve": `Sync conflicts ${NEEDS_TAB}.`,
};

type HttpRequest = { method?: unknown; path?: unknown; headers?: Record<string, string> };

const headerOf = (headers: Record<string, string> | undefined, name: string) => {
  if (!headers) {
    return undefined;
  }
  const wanted = name.toLowerCase();
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === wanted);
  return key === undefined ? undefined : headers[key];
};

/** a request's method: GET when not given, nothing (refused) when not a string */
const methodOf = (method: unknown) => {
  if (method === undefined || method === null) {
    return "GET";
  }
  return typeof method === "string" ? method.toUpperCase() : "";
};

/** the scenes API requests a server tab serves: reads, new scenes (never a replace), rename, trash */
const httpRefusal = (request: HttpRequest | undefined): string | null => {
  const method = methodOf(request?.method);
  const path = typeof request?.path === "string" ? request.path : "";
  if (!path.startsWith("/api/scenes")) {
    return "Not a scenes request.";
  }
  if (method === "GET" || method === "DELETE" || (method === "POST" && /\/rename(?:\?|$)/.test(path))) {
    return null;
  }
  if (method === "PUT") {
    const base = String(headerOf(request?.headers, "X-Base-Md5") ?? headerOf(request?.headers, "X-Base-Sha") ?? "").trim();
    return base === "none" ? null : `Replacing a whole scene (save_scene with replace: true) ${NEEDS_TAB}. Change it with read_scene + edit_scene.`;
  }
  return `${method} is not served here.`;
};

/** a picture needs a scene by name, or the scene's data: there is no canvas here */
const renderRefusal = (command: { sceneName?: unknown; scene?: unknown; conflict?: unknown }) => {
  if (command.conflict) {
    return REFUSED["conflict-info"];
  }
  return command.sceneName === undefined && !command.scene ? "view_scene needs a scene name here: there is no open scene." : null;
};

/** why a server tab refuses this command (null: it runs it) */
export const serverTabRefusal = (command: unknown): string | null => {
  const given = (command && typeof command === "object" ? command : {}) as { type?: unknown; open?: unknown; replace?: unknown; request?: HttpRequest };
  const type = typeof given.type === "string" ? given.type : "";
  if (given.open === true) {
    return `open: true ${NEEDS_TAB}.`;
  }
  if (given.replace === true) {
    return `replace: true ${NEEDS_TAB}.`;
  }
  if (!ALLOWED.has(type)) {
    return REFUSED[type] ?? `"${type}" ${NEEDS_TAB}.`;
  }
  if (type === "http") {
    return httpRefusal(given.request);
  }
  return type === "render" ? renderRefusal(given as { sceneName?: unknown; scene?: unknown; conflict?: unknown }) : null;
};

/** what app_status says about a server tab */
export const SERVER_TAB_INFO =
  "The user has no Kurviq tab open; you work on Kurviq's server on their own cloud scenes. Nobody watches; they see your changes when they open the scene. " +
  "Scenes are read and saved in Kurviq cloud directly (each edit is one version). Not here: opening scenes, replacing a whole scene, local-only scenes, short links, sync conflicts.";
