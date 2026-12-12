// Sign-in for agents (OAuth 2.1, as the MCP spec has it), on the server since
// phase 6 (before: the Worker's online/worker/oauth.ts, kept there for the way
// back). The agent adds https://kurviq.com/mcp, its client opens the user's
// browser, the user allows it there, and the client keeps the tokens it gets.
//
//   /.well-known/oauth-protected-resource[/mcp]  where to sign in (RFC 9728)
//   /.well-known/oauth-authorization-server       the endpoints (RFC 8414)
//   POST /oauth/register   a client registers itself (RFC 7591)
//   GET  /mcp/oauth/authorize  the page that asks the user (it reads this
//                          browser's agent key, which only Kurviq's own pages can read)
//   POST /oauth/approve    the page's "Allow": a one-time code for the client
//   POST /oauth/token      code (+ PKCE) or refresh token -> tokens
//
// Client ids, codes and tokens are sealed exactly as the Worker sealed them
// (../sealCompat.ts, COOKIE_KEY, the same purposes), so tokens from before the
// switch keep working and the Worker reads ours if it takes the routes back.
// A code is good once: its id goes into oauth_codes_used until it expires.
//
// New with server sessions: approved by a signed-in browser, the code and its
// tokens carry the account (u) and its agent_epoch (ae). "Sign out
// everywhere" raises the epoch (../sessions.ts endAllSessions): every token
// of that account issued before is refused from then on. Tokens without an
// account (approved signed out, or issued by the Worker) run out as before.
//
// New with the server tab (specs/2026-12-12-server-tab-concept.md §1): a code
// redeemed for an account makes a grant (./grants.ts); its tokens carry the
// grant's id (g), refresh tokens also its rotation counter (r). A token is
// good only while its grant is. Tokens from before (no g) keep working with a
// user tab unless their browser signed its agents out (a tombstone); a bound
// one is exchanged into a legacy grant at its next refresh.

import { b64url, hex, seal, sha256, unseal } from "../sealCompat";
import { sessionOfRequest } from "../sessions";
import { pageSessionOf } from "../signIn";
import { createGrant, exchangeLegacy, legacyName, legacyRefused, liveGrant, rotateRefresh } from "./grants";
import { readLimitedText } from "../web";

import type { Sql } from "../db";
import type { SealKeys } from "../sealCompat";
import type { StateCtx } from "../serverState";
import type { GrantRow } from "./grants";

const CODE_SECONDS = 60;
const ACCESS_SECONDS = 60 * 60;
const REFRESH_SECONDS = 90 * 24 * 60 * 60;
const UPLOAD_SECONDS = 7 * 24 * 60 * 60;

/** a browser's agent key (made by the approval page or the app) */
export const AGENT_KEY_RE = /^[A-Za-z0-9_-]{32}$/;

/** registration and token requests are small forms or JSON documents */
const MAX_BODY = 16 * 1024;

type Client = { r: string[]; n: string };
/** the account a code or token is bound to (approved by a signed-in browser): its id and agent_epoch then */
type Bound = { u?: string; ae?: number };
/** n: the code's own id, redeemed once; cn: the client's name (for the grant made when it is redeemed) */
type Code = Bound & { p: string; c: string; r: string; cc: string; e: number; n: string; cn?: string };
/** g: the grant (tokens approved before grants have none); r: a refresh token's rotation counter */
type Grant = Bound & { p: string; c: string; e: number; g?: string; r?: number };
/** g, c: the grant and client (upload tokens made before grants have neither: they reach user tabs only) */
type Upload = Bound & { p: string; e: number; g?: string; c?: string };

/**
 * Who an agent request is for: the pairing, and the account it was allowed by
 * (if any); with a grant (./grants.ts) its id, the client tag, whether it may
 * work without an open tab, and whether it was exchanged from a token from
 * before grants (legacy: never without a tab).
 */
export type AgentAccess = { pairing: string; user?: string; epoch?: number; grant?: string; client?: string; withoutTab?: boolean; legacy?: boolean };

const now = () => Math.floor(Date.now() / 1000);

/** the pairing of an agent key: its hash, so the key itself is never stored or sent */
export const pairingName = async (key: string) => hex(await sha256(`kurviq-pairing:${key}`));

/** a client id, short: what codes and tokens are bound to */
const clientTag = async (clientId: string) => hex(await sha256(`kurviq-client:${clientId}`)).slice(0, 32);

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Protocol-Version",
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS, ...headers },
  });

const oauthError = (status: number, error: string, description: string) => json(status, { error, error_description: description });

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** loopback (any port, as native apps use) or https, without credentials or fragment; nothing else may receive codes */
const allowedRedirect = (uri: string) => {
  try {
    const url = new URL(uri);
    if (url.hash || url.username || url.password) {
      return false;
    }
    if (url.protocol === "https:") {
      return true;
    }
    return url.protocol === "http:" && LOOPBACK.has(url.hostname);
  } catch {
    return false;
  }
};

const sameLoopback = (known: string, uri: string) => {
  try {
    const a = new URL(known);
    const b = new URL(uri);
    return a.protocol === "http:" && b.protocol === "http:" && LOOPBACK.has(a.hostname) && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
  } catch {
    return false;
  }
};

/** a registered redirect URI matches: the same address, or a loopback one on another port (RFC 8252) */
export const redirectMatches = (registered: string[], uri: string) => allowedRedirect(uri) && registered.some((known) => known === uri || sameLoopback(known, uri));

const protectedResourceMetadata = (origin: string) => ({
  resource: `${origin}/mcp`,
  authorization_servers: [origin],
  bearer_methods_supported: ["header"],
  resource_name: "Kurviq",
  resource_documentation: `${origin}/llms.txt`,
});

const authorizationServerMetadata = (origin: string) => ({
  issuer: origin,
  authorization_endpoint: `${origin}/mcp/oauth/authorize`,
  token_endpoint: `${origin}/oauth/token`,
  registration_endpoint: `${origin}/oauth/register`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
  scopes_supported: ["kurviq"],
  service_documentation: `${origin}/llms.txt`,
});

/** 401 for /mcp without (valid) sign-in: tells the client where to sign in */
export const unauthorized = (origin: string, invalid = false) =>
  new Response(
    JSON.stringify({
      error: invalid ? "invalid_token" : "unauthorized",
      error_description: invalid
        ? "The Kurviq token expired or is not valid any more: sign in again."
        : `Kurviq's MCP needs a sign-in: add ${origin}/mcp as a remote MCP server (Streamable HTTP, OAuth); your client opens the user's browser, where the user allows it. See ${origin}/llms.txt`,
    }),
    {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        ...CORS,
        "Access-Control-Expose-Headers": "WWW-Authenticate",
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"${invalid ? ', error="invalid_token"' : ""}`,
      },
    },
  );

/** the sealing keys (COOKIE_KEY); null: agents' sign-in is not configured */
export const sealKeysOf = (ctx: StateCtx): SealKeys | null => (ctx.config.cookieKey ? { current: ctx.config.cookieKey, previous: ctx.config.cookieKeyPrevious } : null);

/**
 * Still valid for its account? Bound tokens end when the account's
 * agent_epoch moved on (sign out everywhere) or the account is deleted.
 */
export const boundValid = async (sql: Sql, bound: Bound) => {
  if (bound.u === undefined) {
    return true;
  }
  if (typeof bound.u !== "string" || !/^[0-9a-f-]{36}$/.test(bound.u)) {
    return false;
  }
  const [row] = await sql<{ agent_epoch: number }[]>`select agent_epoch from users where id = ${bound.u} and deleted_at is null`;
  return !!row && row.agent_epoch === bound.ae;
};

const boundOf = (bound: Bound): Bound => (bound.u === undefined ? {} : { u: bound.u, ae: bound.ae });

const accessOf = (pairing: string, bound: Bound): AgentAccess => (bound.u === undefined ? { pairing } : { pairing, user: bound.u, epoch: bound.ae });

/** the access of a token with a live grant */
const grantAccess = (row: GrantRow, epoch: number | undefined, client: string | undefined): AgentAccess => ({
  pairing: row.pairing,
  user: row.user_id,
  epoch,
  grant: row.id,
  ...(client ? { client } : {}),
  withoutTab: row.without_tab && !row.legacy,
  legacy: row.legacy,
});

/**
 * The access a token's claims give, or null (refused): with a grant (g) while
 * the grant is live (./grants.ts liveGrant); without (approved before grants,
 * or signed out) as before (the account's epoch), unless the browser signed
 * its agents out since (a tombstone) or the agent's legacy grant was signed out.
 */
export const accessOfClaims = async (ctx: StateCtx, claims: Bound & { p: string; g?: string; c?: string }): Promise<AgentAccess | null> => {
  if (typeof claims.p !== "string") {
    return null;
  }
  if (claims.g !== undefined) {
    if (typeof claims.g !== "string" || typeof claims.u !== "string") {
      return null;
    }
    const row = await liveGrant(ctx.sql, { g: claims.g, u: claims.u, ae: claims.ae, p: claims.p });
    return row ? grantAccess(row, claims.ae, claims.c) : null;
  }
  if (!(await boundValid(ctx.sql, claims)) || (await legacyRefused(ctx.sql, { p: claims.p, u: claims.u, c: claims.c }))) {
    return null;
  }
  const access = accessOf(claims.p, claims);
  return claims.u === undefined ? access : { ...access, legacy: true };
};

/** who a request's bearer token is for; "invalid"; or null (no token) */
export const bearerAccess = async (request: Request, ctx: StateCtx, keys: SealKeys): Promise<AgentAccess | "invalid" | null> => {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("Authorization") || "");
  if (!match) {
    return null;
  }
  const grant = await unseal<Grant>(keys, match[1], "oauth-access");
  if (!grant || grant.e <= now()) {
    return "invalid";
  }
  return (await accessOfClaims(ctx, grant)) ?? "invalid";
};

/** the address agents upload images and big edits to (curl can't sign in): this pairing (and grant), for a week */
export const uploadToken = (keys: SealKeys, access: AgentAccess) =>
  seal(
    keys,
    {
      p: access.pairing,
      e: now() + UPLOAD_SECONDS,
      ...(access.user === undefined ? {} : { u: access.user, ae: access.epoch }),
      ...(access.grant ? { g: access.grant, ...(access.client ? { c: access.client } : {}) } : {}),
    } satisfies Upload,
    "mcp-upload",
  );

/** the access of an upload address; one from before grants (no g) reaches user tabs only */
export const uploadAccess = async (ctx: StateCtx, keys: SealKeys, token: string): Promise<AgentAccess | null> => {
  const upload = await unseal<Upload>(keys, token, "mcp-upload");
  if (!upload || upload.e <= now()) {
    return null;
  }
  const access = await accessOfClaims(ctx, upload);
  return access && !upload.g ? { ...access, withoutTab: false } : access;
};

/**
 * JSON inside <script type="application/json">: nothing in it can end the
 * script element or start markup (`<`, `>`, `&` as \u escapes), and the line
 * separators JavaScript reads as line ends are escaped too.
 */
export const scriptJson = (value: unknown) =>
  JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (char) => String.raw`\u${char.codePointAt(0)!.toString(16).padStart(4, "0")}`);

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

/** who asks, in words: an app on this computer (loopback) or a website */
const describeRedirect = (uri: string) => redirectHostOf(uri) ?? "an app on this computer";

/** the host a grant names next to the client's name: a website's; null for an app on the user's computer (loopback) */
export const redirectHostOf = (uri: string) => {
  try {
    const url = new URL(uri);
    return url.protocol === "https:" ? url.hostname : null;
  } catch {
    return null;
  }
};

const page = (title: string, body: string, nonce: string, status = 200) =>
  new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · Kurviq</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f6f9; --card: #fff; --text: #1b1b1f; --muted: #6b6b76; --border: #e4e4ea; --primary: #6965db; --primary-text: #fff; }
  @media (prefers-color-scheme: dark) { :root { --bg: #121214; --card: #1e1e22; --text: #ececf1; --muted: #a0a0ab; --border: #33333a; --primary: #a8a5ff; --primary-text: #121214; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  .card { width: 100%; max-width: 440px; background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 28px; box-shadow: 0 12px 40px rgba(0,0,0,.08); }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 18px; margin-bottom: 18px; }
  .brand img { width: 28px; height: 28px; border-radius: 7px; }
  h1 { font-size: 20px; line-height: 1.3; margin: 0 0 8px; }
  p { margin: 0 0 12px; color: var(--muted); }
  ul { margin: 0 0 16px; padding-left: 20px; color: var(--muted); }
  strong { color: var(--text); }
  .row { display: flex; gap: 10px; margin-top: 20px; flex-wrap: wrap; }
  button { font: inherit; font-weight: 600; border-radius: 10px; padding: 10px 18px; cursor: pointer; border: 1px solid var(--border); background: transparent; color: var(--text); }
  button.primary { background: var(--primary); border-color: var(--primary); color: var(--primary-text); }
  button:disabled { opacity: .6; cursor: default; }
  .note { font-size: 14px; padding: 10px 12px; border-radius: 10px; background: color-mix(in srgb, var(--primary) 10%, transparent); color: var(--text); margin-top: 12px; }
  .error { color: #e03131; }
  [hidden] { display: none !important; }
</style>
</head>
<body><main class="card"><div class="brand"><img src="/apple-touch-icon.png" alt="">Kurviq</div>${body}</main>
</body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": `default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
      },
    },
  );

const errorPage = (message: string) => page("Can't connect", `<h1>This agent can't connect</h1><p class="error">${escapeHtml(message)}</p>`, "none", 400);

/** the browser side of "Allow": reads this browser's agent key (only Kurviq's own pages can) */
const approveScript = String.raw`
const params = JSON.parse(document.getElementById("params").textContent);
const KEY = "kurviq-agent-key";
const read = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
const makeKey = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const $ = (id) => document.getElementById(id);
const hasKey = !!read();
$("ready").hidden = !hasKey;
$("nokey").hidden = hasKey;
const fail = (message) => { $("error").textContent = message; $("error").hidden = false; document.querySelectorAll("button").forEach((b) => (b.disabled = false)); };
const allow = async () => {
  document.querySelectorAll("button").forEach((b) => (b.disabled = true));
  let key = read();
  if (!key) {
    key = makeKey();
    try { localStorage.setItem(KEY, key); } catch { return fail("This browser doesn't let Kurviq store its agent access."); }
  }
  try {
    const res = await fetch("/oauth/approve", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...params, key }) });
    const body = await res.json();
    if (!res.ok || !body.redirect) return fail(body.error_description || body.error || "Something went wrong.");
    $("done").hidden = false;
    location.href = body.redirect;
  } catch { fail("Kurviq could not be reached. Try again."); }
};
$("allow").addEventListener("click", allow);
$("allow-new").addEventListener("click", allow);
$("deny").addEventListener("click", () => { location.href = params.denyUrl; });
$("deny-new").addEventListener("click", () => { location.href = params.denyUrl; });
$("copy").addEventListener("click", () => navigator.clipboard.writeText(location.href).then(() => ($("copy").textContent = "Copied ✓")));
`;

const redirectTo = (location: string) => new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });

/** the account a page was shown for, as sent back with its "Allow": the account's id, "" signed out */
const accountOfPage = (session: { user: { id: string } } | null) => session?.user.id ?? "";

/** what the page says about the account the agent will work for (the approval is bound to it) */
const accountNote = (email: string | null) =>
  email
    ? `<p class="note">For your Kurviq account <strong>${escapeHtml(email)}</strong>. It works with this account only. Whether it may also work while no Kurviq tab is open, you decide later in Kurviq → Agents (off unless you switch it on).</p>`
    : `<p class="note">You are not signed in to Kurviq in this browser: the agent works only while Kurviq is open here, signed out. To use it with your account, sign in to Kurviq first and open this page again.</p>`;

const authorizePage = async (url: URL, keys: SealKeys, ctx: StateCtx, request: Request) => {
  const q = url.searchParams;
  const clientId = q.get("client_id") || "";
  const redirectUri = q.get("redirect_uri") || "";
  const client = await unseal<Client>(keys, clientId, "oauth-client");
  if (!client) {
    return errorPage("Unknown agent (its registration isn't from Kurviq). Remove Kurviq from the agent and add it again.");
  }
  if (!redirectUri || !redirectMatches(client.r, redirectUri)) {
    return errorPage("The agent's return address doesn't match its registration.");
  }
  const back = (params: Record<string, string>) => {
    const target = new URL(redirectUri);
    for (const [name, value] of Object.entries(params)) {
      target.searchParams.set(name, value);
    }
    if (q.get("state")) {
      target.searchParams.set("state", q.get("state")!);
    }
    return target.toString();
  };
  if (q.get("response_type") !== "code") {
    return redirectTo(back({ error: "unsupported_response_type" }));
  }
  if (!q.get("code_challenge") || q.get("code_challenge_method") !== "S256") {
    return redirectTo(back({ error: "invalid_request", error_description: "PKCE with S256 is required" }));
  }
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  // the account this page is shown for: "Allow" is refused when the browser's sign-in changed since
  const session = await sessionOfRequest(ctx.sql, request, ctx.config.publicOrigin).catch(() => null);
  const params = {
    account: accountOfPage(session),
    client_id: clientId,
    redirect_uri: redirectUri,
    state: q.get("state") || "",
    code_challenge: q.get("code_challenge"),
    denyUrl: back({ error: "access_denied", error_description: "The user did not allow access" }),
  };
  const name = escapeHtml(client.n || "An AI agent");
  const from = escapeHtml(describeRedirect(redirectUri));
  return page(
    "Allow an agent",
    `<h1>Allow <strong>${name}</strong> to use Kurviq?</h1>
<p>It asks from ${from}. Once allowed, it can do what you can do in Kurviq in this browser, while a Kurviq tab is open here:</p>
<ul><li>read, draw and edit your scenes</li><li>create, rename and delete scenes</li></ul>
${accountNote(session?.user.email ?? null)}
<div id="ready" hidden>
  <div class="row"><button id="allow" class="primary" type="button">Allow</button><button id="deny" type="button">Cancel</button></div>
  <p class="note">By allowing it you accept Kurviq's <a href="/terms" target="_blank" rel="noopener">terms of use</a>; see also <a href="/privacy" target="_blank" rel="noopener">privacy</a>.</p>
</div>
<div id="nokey" hidden>
  <p class="note">Agent access isn't turned on in this browser. <strong>Do you use Kurviq in another browser?</strong> Open this page there instead: copy its address into that browser.</p>
  <div class="row"><button id="copy" type="button">Copy this page's address</button></div>
  <div class="row"><button id="allow-new" class="primary" type="button">Use this browser and allow</button><button id="deny-new" type="button">Cancel</button></div>
</div>
<p id="error" class="error" hidden></p>
<p id="done" hidden>Allowed. You can close this page and go back to your agent.</p>
<p style="font-size:14px;margin-top:16px">You can sign out an agent, or every agent, at any time in Kurviq: Agents.</p>
<script type="application/json" id="params">${scriptJson(params)}</script>
<script nonce="${nonce}">${approveScript}</script>`,
    nonce,
  );
};

/** a form or JSON body (at most MAX_BODY bytes; a bigger one reads as empty) as strings */
const readBody = async (request: Request): Promise<Record<string, string>> => {
  const text = (await readLimitedText(request.body, MAX_BODY)) ?? "";
  const type = request.headers.get("Content-Type") || "";
  if (type.includes("application/json")) {
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) ?? {};
    } catch {}
    return Object.fromEntries(Object.entries(body).map(([key, value]) => [key, String(value ?? "")])); // NOSONAR S6551: JSON values deliberately use the same String coercion as form values
  }
  return Object.fromEntries(new URLSearchParams(text));
};

/** the tokens of a pairing and client (with a grant: its id in both, the rotation counter in the refresh token) */
const issueTokens = async (keys: SealKeys, pairing: string, client: string, bound: Bound, grant?: { g: string; r: number }) => ({
  access_token: await seal(keys, { p: pairing, c: client, e: now() + ACCESS_SECONDS, ...boundOf(bound), ...(grant ? { g: grant.g } : {}) } satisfies Grant, "oauth-access"),
  token_type: "Bearer",
  expires_in: ACCESS_SECONDS,
  refresh_token: await seal(keys, { p: pairing, c: client, e: now() + REFRESH_SECONDS, ...boundOf(bound), ...(grant ? { g: grant.g, r: grant.r } : {}) } satisfies Grant, "oauth-refresh"),
  scope: "kurviq",
});

const pkceMatches = async (verifier: string, challenge: string) => /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) && b64url(await sha256(verifier)) === challenge;

const registerClient = async (request: Request, keys: SealKeys) => {
  let body: { redirect_uris?: unknown; client_name?: unknown } | null = null;
  try {
    body = JSON.parse((await readLimitedText(request.body, MAX_BODY)) ?? "");
  } catch {}
  const uris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 10 || !uris.every(allowedRedirect)) {
    return oauthError(400, "invalid_redirect_uri", "redirect_uris: one or more https or loopback (http://localhost) addresses");
  }
  const name = String(body?.client_name ?? "").slice(0, 80); // NOSONAR S6551: the client display name deliberately accepts the existing String coercion
  const clientId = await seal(keys, { r: uris, n: name } satisfies Client, "oauth-client");
  return json(201, {
    client_id: clientId,
    client_id_issued_at: now(),
    redirect_uris: uris,
    client_name: name || undefined,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
};

const approveClient = async (request: Request, ctx: StateCtx, keys: SealKeys) => {
  // only Kurviq's own approval page (and it needs the browser's agent key anyway)
  const sameOrigin = request.headers.get("Sec-Fetch-Site") === "same-origin" || request.headers.get("Origin") === ctx.config.publicOrigin;
  if (!sameOrigin) {
    return oauthError(403, "forbidden", "Not from Kurviq's approval page");
  }
  const body = await readBody(request);
  const client = await unseal<Client>(keys, body.client_id, "oauth-client");
  if (!client || !redirectMatches(client.r, body.redirect_uri || "")) {
    return oauthError(400, "invalid_client", "Unknown agent or return address");
  }
  if (!AGENT_KEY_RE.test(body.key || "") || !body.code_challenge) {
    return oauthError(400, "invalid_request", "Missing agent access or PKCE challenge");
  }
  // signed in: the agent belongs to this account too (sign out everywhere ends it); a sign-in from before the switch is taken over first
  let session: Awaited<ReturnType<typeof pageSessionOf>>;
  try {
    session = await pageSessionOf(ctx, request);
  } catch {
    return oauthError(503, "temporarily_unavailable", "Kurviq can't check your sign-in right now: try again in a moment");
  }
  // bound to the account the page was shown for (a page from before grants sends none: taken as it is)
  if (body.account !== undefined && body.account !== accountOfPage(session)) {
    return oauthError(409, "account_changed", "Your Kurviq sign-in changed since this page was opened: reload it and check the account before you allow the agent.");
  }
  const code = await seal(
    keys,
    {
      p: await pairingName(body.key),
      c: await clientTag(body.client_id),
      r: body.redirect_uri,
      cc: body.code_challenge,
      e: now() + CODE_SECONDS,
      n: b64url(crypto.getRandomValues(new Uint8Array(18))),
      ...(client.n ? { cn: client.n } : {}),
      ...(session ? { u: session.user.id, ae: session.user.agentEpoch } : {}),
    } satisfies Code,
    "oauth-code",
  );
  const target = new URL(body.redirect_uri);
  target.searchParams.set("code", code);
  if (body.state) {
    target.searchParams.set("state", body.state);
  }
  return json(200, { redirect: target.toString() });
};

/** the code is redeemed now, for good: true the first time, false after (its id is noted until it expires) */
export const redeemCode = async (sql: Sql, id: string, expiresAt: number) => {
  if (!/^[\w-]{16,64}$/.test(id)) {
    return false;
  }
  const rows = await sql`insert into oauth_codes_used (code_id, expires_at) values (${id}, ${new Date(expiresAt * 1000)}) on conflict (code_id) do nothing returning code_id`;
  return rows.length === 1;
};

/** redeemed codes past their expiry (the retention job) */
export const pruneUsedCodes = async (sql: Sql, at = Date.now()) => (await sql`delete from oauth_codes_used where expires_at <= ${new Date(at)}`).count;

const exchangeCode = async (ctx: StateCtx, keys: SealKeys, body: Record<string, string>) => {
  const code = await unseal<Code>(keys, body.code, "oauth-code");
  if (!code || code.e <= now()) {
    return oauthError(400, "invalid_grant", "The code expired or is not valid: sign in again");
  }
  if (code.c !== (await clientTag(body.client_id || "")) || code.r !== body.redirect_uri) {
    return oauthError(400, "invalid_grant", "The code was issued to another client or return address");
  }
  if (!(await pkceMatches(body.code_verifier || "", code.cc))) {
    return oauthError(400, "invalid_grant", "PKCE verification failed");
  }
  // checked last: a code a client got wrong (verifier, address) is not used up
  if (!code.n || !(await redeemCode(ctx.sql, code.n, code.e))) {
    return oauthError(400, "invalid_grant", "The code was used already: sign in again");
  }
  if (!(await boundValid(ctx.sql, code))) {
    return oauthError(400, "invalid_grant", "Signed out everywhere since: sign in again");
  }
  if (code.u === undefined) {
    // allowed signed out: no account, no grant (as before), unless the browser signed its agents out meanwhile
    if (await legacyRefused(ctx.sql, { p: code.p })) {
      return oauthError(400, "invalid_grant", "Agents were signed out in that browser since: allow the agent again");
    }
    return json(200, await issueTokens(keys, code.p, code.c, code));
  }
  // every approval is a new grant (never one revoked before)
  const row = await createGrant(ctx.sql, { user: code.u, pairing: code.p, client: code.c, name: code.cn ?? "", redirectHost: redirectHostOf(code.r) });
  if (!row) {
    return oauthError(400, "invalid_grant", "Agents were signed out in that browser since: allow the agent again");
  }
  return json(200, await issueTokens(keys, code.p, code.c, code, { g: row.id, r: row.refresh_seq }));
};

const refreshRefused = () => oauthError(400, "invalid_grant", "The refresh token expired or is not valid: sign in again");

/** the client's name from its client id (a legacy grant's name), if the client sent it */
const clientNameOf = async (keys: SealKeys, clientId: string | undefined) => (clientId ? ((await unseal<Client>(keys, clientId, "oauth-client"))?.n ?? "") : "");

/** a refresh token with a grant: rotated (the previous one only within the parallel-refresh window) */
const refreshGranted = async (ctx: StateCtx, keys: SealKeys, grant: Grant & { g: string }) => {
  if (typeof grant.u !== "string" || !(await liveGrant(ctx.sql, { g: grant.g, u: grant.u, ae: grant.ae, p: grant.p }))) {
    return refreshRefused();
  }
  const r = await rotateRefresh(ctx.sql, grant.g, typeof grant.r === "number" ? grant.r : -1);
  if (r === null) {
    return oauthError(400, "invalid_grant", "This refresh token was used already (a newer one was issued): sign in again");
  }
  return json(200, await issueTokens(keys, grant.p, grant.c, grant, { g: grant.g, r }));
};

/** a refresh token from before grants: bound to an account, exchanged into a legacy grant (once); unbound as before */
const refreshLegacy = async (ctx: StateCtx, keys: SealKeys, grant: Grant, clientId: string | undefined) => {
  if (!(await boundValid(ctx.sql, grant)) || (await legacyRefused(ctx.sql, { p: grant.p, u: grant.u, c: grant.c }))) {
    return refreshRefused();
  }
  if (grant.u === undefined) {
    return json(200, await issueTokens(keys, grant.p, grant.c, grant));
  }
  const name = (await clientNameOf(keys, clientId)) || legacyName(new Date());
  const row = await exchangeLegacy(ctx.sql, { user: grant.u, pairing: grant.p, client: grant.c, name });
  if (!row) {
    return oauthError(400, "invalid_grant", "This refresh token was exchanged already, or the agent was signed out: sign in again");
  }
  return json(200, await issueTokens(keys, grant.p, grant.c, grant, { g: row.id, r: row.refresh_seq }));
};

const exchangeRefresh = async (ctx: StateCtx, keys: SealKeys, body: Record<string, string>) => {
  const grant = await unseal<Grant>(keys, body.refresh_token, "oauth-refresh");
  if (!grant || grant.e <= now() || typeof grant.p !== "string") {
    return refreshRefused();
  }
  if (body.client_id && grant.c !== (await clientTag(body.client_id))) {
    return oauthError(400, "invalid_grant", "The refresh token belongs to another client");
  }
  if (grant.g !== undefined) {
    return typeof grant.g === "string" ? refreshGranted(ctx, keys, grant as Grant & { g: string }) : refreshRefused();
  }
  return refreshLegacy(ctx, keys, grant, body.client_id);
};

const exchangeToken = async (request: Request, ctx: StateCtx, keys: SealKeys) => {
  const body = await readBody(request);
  if (body.grant_type === "authorization_code") {
    return exchangeCode(ctx, keys, body);
  }
  if (body.grant_type === "refresh_token") {
    return exchangeRefresh(ctx, keys, body);
  }
  return oauthError(400, "unsupported_grant_type", "authorization_code or refresh_token");
};

/** an OAuth path (metadata, registration, approval, tokens) */
export const isOAuthPath = (path: string) =>
  path.startsWith("/.well-known/oauth-protected-resource") ||
  path === "/.well-known/oauth-authorization-server" ||
  path === "/.well-known/openid-configuration" ||
  path.startsWith("/oauth/") ||
  path === "/mcp/oauth/authorize";

/** the OAuth routes; null for any other request */
export const handleOAuth = async (request: Request, ctx: StateCtx): Promise<Response | null> => {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!isOAuthPath(path)) {
    return null;
  }
  const origin = ctx.config.publicOrigin;
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (path.startsWith("/.well-known/oauth-protected-resource")) {
    return json(200, protectedResourceMetadata(origin));
  }
  if (path === "/.well-known/oauth-authorization-server" || path === "/.well-known/openid-configuration") {
    return json(200, authorizationServerMetadata(origin));
  }
  const keys = sealKeysOf(ctx);
  if (!keys) {
    return oauthError(503, "temporarily_unavailable", "Agent sign-in is not configured on this Kurviq server");
  }
  const routes: Record<string, () => Promise<Response>> = {
    "POST /oauth/register": () => registerClient(request, keys),
    "GET /mcp/oauth/authorize": () => authorizePage(url, keys, ctx, request),
    "GET /oauth/authorize": () => authorizePage(url, keys, ctx, request),
    "POST /oauth/approve": () => approveClient(request, ctx, keys),
    "POST /oauth/token": () => exchangeToken(request, ctx, keys),
  };
  const route = routes[`${request.method} ${path}`];
  return route ? route() : oauthError(404, "not_found", "Unknown OAuth endpoint");
};
