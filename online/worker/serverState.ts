// Phase 6 (specs/2026-12-10-cloud-scenes-concept.html): sign-in, agents,
// statistics, feedback, contact messages and short links live on Kurviq's
// server (online/server/src/serverState.ts). The switch SERVER_STATE
// (wrangler.jsonc) says where:
//
//   "off" (default)  the Worker as before: its Durable Objects and D1
//   "on"             the Worker forwards these routes to the server and asks it
//                    for the rest (who a session is, the day's statistics key)
//
// The old code stays for 30 days after the switch as the way back (D1 stays
// read-only then); phase 8 removes it.

import { signEdge } from "../server/src/edge";
import { isDevOrigin } from "./origins";

import type { EdgeUser } from "../server/src/edge";

export type ServerStateEnv = {
  SERVER_STATE?: string;
  /** the server (./cloud.ts): its tunnel hostname, the shared secret, Cloudflare Access' service token */
  CLOUD_ORIGIN?: string;
  EDGE_SECRET?: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  /** wrangler dev only: this dev server's real address (./auth.ts) */
  DEV_ORIGIN?: string;
};

/** the state is on the server (switched on, and the server is configured) */
export const serverStateOn = (env: ServerStateEnv) => env.SERVER_STATE === "on" && !!env.CLOUD_ORIGIN && !!env.EDGE_SECRET;

/** Kurviq's own cookies: the session (__Host-kq, kq on a local http:// server), the sign-in before phase 6 (kq_google), a sign-in under way */
const KURVIQ_COOKIES = new Set(["__Host-kq", "kq", "kq_google", "kq_oauth_state"]);

/** a server tab's pairing socket (online/server/src/agents/routes.ts): its own cookie goes along, no other */
const SERVER_TAB_SOCKET = "/live/server";
/** a server tab's cookie (./serverTab.ts): it goes to the server only with its socket, /live/server */
const SERVER_TAB_COOKIES = new Set(["__Host-kqs", "kqs"]);

/** only Kurviq's cookies go to the server (a cookie set by anything else on kurviq.com stays here); `serverTab`: only the server tab's */
export const kurviqCookies = (header: string | null, serverTab = false) =>
  (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => (serverTab ? SERVER_TAB_COOKIES : KURVIQ_COOKIES).has(part.slice(0, part.indexOf("="))))
    .join("; ");

/**
 * What says who and where the browser is: never passed to the server. Its
 * address reaches the server only as the signed IP (x-kurviq-ip, for its rate
 * limits); the user agent stays here (statistics hash both at the edge).
 */
export const PRIVATE_HEADERS = [
  "user-agent",
  "cf-connecting-ip",
  "cf-connecting-ipv6",
  "cf-pseudo-ipv4",
  "true-client-ip",
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
  "cf-ipcountry",
  "cf-ipcity",
  "cf-ipcontinent",
  "cf-iplatitude",
  "cf-iplongitude",
  "cf-postal-code",
  "cf-metro-code",
  "cf-region",
  "cf-region-code",
  "cf-timezone",
  "cf-ray",
  "cf-visitor",
  "cf-ew-via",
  "cf-worker",
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
];

declare const __KURVIQ_BUILD__: string;

/**
 * The app's build (the Worker and the app are deployed together), sent with
 * every request to the server: agent commands carry it, so a tab compares its
 * own build with the app's, never with the server's (the server is released
 * only when its own code changes).
 */
export const APP_BUILD_HEADER = "x-kurviq-app-build";
const APP_BUILD = typeof __KURVIQ_BUILD__ === "string" ? __KURVIQ_BUILD__ : "";

/** headers a client may not set for the server (the Worker's own), and the private ones */
const DROPPED = ["x-kurviq-user", "x-kurviq-ts", "x-kurviq-ip", "x-kurviq-sig", "cf-access-client-id", "cf-access-client-secret", "x-kurviq-session", APP_BUILD_HEADER, ...PRIVATE_HEADERS];

const offline = () =>
  new Response(JSON.stringify({ error: "Kurviq's server can't be reached right now", offline: true }), {
    status: 502,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

/** what goes to the server with a request: the path (and query), its headers (cleaned by the caller), who (null: the server reads the session itself), the client's address */
export type ServerCall = { path: string; headers: Headers; user: EdgeUser | null; ip: string; webSocket: boolean };

/**
 * The one way to the server: signed for it (../server/src/edge.ts) with
 * Cloudflare Access' service token. A gateway failure (the tunnel, the server
 * down) answers "can't be reached"; the server's own 503 with a JSON body
 * (busy, Google away) is passed on as it is.
 */
export const sendToServer = async (env: ServerStateEnv, request: Request, { path, headers, user, ip, webSocket }: ServerCall): Promise<Response> => {
  if (env.EDGE_SECRET) {
    for (const [name, value] of Object.entries(await signEdge(env.EDGE_SECRET, { method: request.method, path, user, ip }))) {
      headers.set(name, value);
    }
  }
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers.set("CF-Access-Client-Id", env.CF_ACCESS_CLIENT_ID);
    headers.set("CF-Access-Client-Secret", env.CF_ACCESS_CLIENT_SECRET);
  }
  if (APP_BUILD) {
    headers.set(APP_BUILD_HEADER, APP_BUILD);
  }
  let response: Response;
  try {
    response = await fetch(new URL(path, env.CLOUD_ORIGIN).toString(), {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      redirect: "manual",
    });
  } catch {
    return offline();
  }
  if (webSocket) {
    return response; // the upgrade answer with its socket, as it is
  }
  if (response.status >= 520 || response.status === 502 || response.status === 503 || response.status === 504) {
    return response.status === 503 && (response.headers.get("Content-Type") ?? "").includes("json") ? response : offline();
  }
  return response;
};

/**
 * A request to the server, signed (no user: the server reads the session
 * itself) with the client's address. `forwarded`: a browser's request passed
 * on (its cookies limited to Kurviq's, its answer with Set-Cookie); otherwise
 * the Worker's own call.
 */
export const toServer = async (env: ServerStateEnv, request: Request, { ip = "", webSocket = false }: { ip?: string; webSocket?: boolean } = {}): Promise<Response> => {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  for (const name of DROPPED) {
    headers.delete(name);
  }
  // wrangler dev hands the Worker kurviq.com's address: the server knows this dev server by its real one
  if (isDevOrigin(env.DEV_ORIGIN) && headers.get("Origin") === url.origin) {
    headers.set("Origin", env.DEV_ORIGIN!);
  }
  const cookies = kurviqCookies(request.headers.get("Cookie"), url.pathname === SERVER_TAB_SOCKET);
  if (cookies) {
    headers.set("Cookie", cookies);
  } else {
    headers.delete("Cookie");
  }
  return sendToServer(env, request, { path: `${url.pathname}${url.search}`, headers, user: null, ip, webSocket });
};

/** the Worker's own call to the server (an internal route): JSON in, the Response out */
export const callServer = (env: ServerStateEnv, path: string, body?: unknown, { ip = "", method }: { ip?: string; method?: string } = {}) =>
  toServer(
    env,
    new Request(new URL(path, "https://server.invalid"), {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { ip },
  );

/**
 * The routes the server answers when the state is there (browsers' requests,
 * forwarded as they are). /internal/* is never among them.
 */
const FORWARDED_SIGN_IN = /^\/(?:auth\/(?:login|callback|token|logout)$|oauth\/|\.well-known\/(?:oauth-|openid-configuration))/;
const FORWARDED_OTHER = /^\/(?:mcp(?:\/|$)|live\/(?:[A-Za-z0-9_-]{32}|server)$|api\/feedback\/?$|api\/pub(?:\/|$))/;
export const FORWARDED_PATH = { test: (path: string) => FORWARDED_SIGN_IN.test(path) || FORWARDED_OTHER.test(path) };

/**
 * A browser's request for a route that lives on the server (SERVER_STATE on):
 * forwarded as it is, its answer (cookies included) back as it is. null: not
 * one of them, or the state is still here.
 */
export const serverStateRoute = async (
  incoming: Request,
  env: ServerStateEnv,
  url: URL,
  gate: (request: Request) => Promise<Request> = async (request) => request,
): Promise<Response | null> => {
  if (!serverStateOn(env) || !FORWARDED_PATH.test(url.pathname)) {
    return null;
  }
  // a sign-in sealed before the switch that "sign out everywhere" ended here doesn't go along (./auth.ts withoutEndedLegacy)
  const request = await gate(incoming).catch(() => null);
  if (!request) {
    return offline();
  }
  const webSocket = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  // a tab's agent socket: only Kurviq's own pages (browsers always send Origin with a WebSocket); the server checks again
  if (webSocket && request.headers.get("Origin") !== url.origin) {
    return new Response("Forbidden", { status: 403 });
  }
  return toServer(env, request, { ip: request.headers.get("CF-Connecting-IP") ?? "", webSocket });
};
