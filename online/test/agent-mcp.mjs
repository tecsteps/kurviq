// The remote MCP for agents end to end (no browser): an agent signs in with
// OAuth (register, the approval page's "Allow" with a browser agent key, the
// code with PKCE, refresh), a fake Kurviq tab connects to its pairing over
// /live/<key> and answers commands, and the agent's tool calls reach it.
// Runs against either side of SERVER_STATE (online/worker/serverState.ts):
//
//   through the Worker (any SERVER_STATE):  BASE=http://localhost:8790 node online/test/agent-mcp.mjs
//   straight at a server (signed like the Worker, ./smoke.mjs):
//     SERVER=http://localhost:18183 EDGE_SECRET=… [PUBLIC_ORIGIN=http://localhost:18183] \
//     [DATABASE_URL=postgres://kurviq_app:…@127.0.0.1:55432/<db>] node online/test/agent-mcp.mjs
//
// With DATABASE_URL (server only) it also checks "sign out everywhere": an
// agent allowed by a signed-in browser loses its tokens when the account's
// agent_epoch is raised.
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(new URL("../server/package.json", import.meta.url));
const WebSocket = require("ws");

const SERVER = process.env.SERVER;
const SECRET = process.env.EDGE_SECRET;
const BASE = SERVER ?? process.env.BASE ?? "http://localhost:8790";
/** the address the pages are on (Origin): the Worker's, or the server's PUBLIC_ORIGIN */
const ORIGIN = SERVER ? (process.env.PUBLIC_ORIGIN ?? SERVER) : BASE;
const REDIRECT = "http://127.0.0.1:9/callback";

let failures = 0;
const ok = (cond, what, extra) => {
  const detail = cond || extra === undefined ? "" : ` -> ${JSON.stringify(extra).slice(0, 400)}`;
  console.log(`${cond ? "PASS" : "FAIL"} ${what}${detail}`);
  if (!cond) failures++;
};

const enc = new TextEncoder();
const hmac = SECRET ? await crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]) : null;

/** the Worker's signature (online/server/src/edge.ts), when talking to a server directly */
const signed = async (method, path) => {
  if (!SERVER) {
    return {};
  }
  const ts = String(Date.now());
  const ip = "127.0.0.1";
  const sig = Buffer.from(await crypto.subtle.sign("HMAC", hmac, enc.encode(`kurviq-edge-v1\n${ts}\n${method}\n${path}\n\n${ip}`))).toString("hex");
  return { "x-kurviq-user": "", "x-kurviq-ts": ts, "x-kurviq-ip": ip, "x-kurviq-sig": sig };
};

const call = async (method, path, { headers = {}, body } = {}) => {
  const res = await fetch(BASE + path, { method, headers: { ...(await signed(method, path)), ...headers }, body, redirect: "manual" }); // NOSONAR S7044: the test's own server under test
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
};

const b64url = (bytes) => Buffer.from(bytes).toString("base64url");

/** register a client, allow it with `key` (optionally signed in: `cookie`), exchange the code */
const signIn = async (key, cookie) => {
  const registered = await call("POST", "/oauth/register", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "agent e2e" }),
  });
  const clientId = registered.json?.client_id;
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const approved = await call("POST", "/oauth/approve", {
    headers: { "Content-Type": "application/json", Origin: ORIGIN, ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify({ client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, state: "s1", key }),
  });
  const code = approved.json?.redirect ? new URL(approved.json.redirect).searchParams.get("code") : null;
  const form = (params) => ({ headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString() });
  const exchange = () => call("POST", "/oauth/token", form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier }));
  const tokens = await exchange();
  return { registered, clientId, approved, code, tokens, exchange, refresh: (refreshToken) => call("POST", "/oauth/token", form({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId })) };
};

/**
 * a fake Kurviq tab on the pairing of `key` (signed in: `cookie`, its account is the session's): answers status, ping,
 * http (the scene list) and uploads. `expect`: the account the tab thinks it has (its Google id or address; signed out
 * without a cookie), as the app sends it (scenes-plugin/src/online/pairing.ts expectedAccount)
 */
const openTab = async (key, cookie, expect = cookie ? undefined : "signed-out") => {
  const expectParam = expect ? `&expect=${encodeURIComponent(expect)}` : "";
  const path = `/live/${key}?tab=e2e-tab${expectParam}`;
  const ws = new WebSocket(BASE.replace(/^http/, "ws") + path, { headers: { Origin: ORIGIN, ...(cookie ? { Cookie: cookie } : {}), ...(await signed("GET", path)) } });
  const seen = [];
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`upgrade refused: ${res.statusCode}`)));
  });
  ws.on("message", (raw) => {
    const text = raw.toString();
    if (text === "pong") {
      seen.push("pong");
      return;
    }
    const message = JSON.parse(text);
    if (message.type !== "command") {
      seen.push(message.type);
      return;
    }
    const { id, command } = message;
    seen.push(command.type);
    const answer = (result) => ws.send(JSON.stringify({ type: "result", id, ok: true, result }));
    if (command.type === "status") {
      answer({ current: "e2e scene", dirty: false, scenes: [], busy: [] });
    } else if (command.type === "ping") {
      answer(true);
    } else if (command.type === "http") {
      answer({ status: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scenes: [{ name: "e2e scene", modified: "2026-12-10T00:00:00Z" }] }) });
    } else if (command.type === "upload") {
      answer({ fileId: command.file.id, width: 20, height: 10 });
    } else {
      ws.send(JSON.stringify({ type: "result", id, ok: false, error: `Unknown command: ${command.type}` }));
    }
  });
  ws.send(JSON.stringify({ type: "state", state: { current: "e2e scene", dirty: false, visible: true, focusedAt: Date.now() } }));
  return { ws, seen };
};

let rpcId = 0;
const mcp = (token, method, params = {}) =>
  call("POST", "/mcp", {
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
const toolText = (res) => res.json?.result?.content?.map((part) => part.text).join("\n") ?? "";

// ---- metadata and sign-in
const meta = await call("GET", "/.well-known/oauth-authorization-server");
// (wrangler dev names the first route's host, kurviq.com, in its own addresses: only the paths are compared there)
const sameAddress = (value, path) => (SERVER ? value === `${ORIGIN}${path}` : typeof value === "string" && value.endsWith(path));
ok(meta.status === 200 && sameAddress(meta.json?.token_endpoint, "/oauth/token"), "authorization server metadata names Kurviq's endpoints", meta.json);
const resource = await call("GET", "/.well-known/oauth-protected-resource/mcp");
ok(sameAddress(resource.json?.resource, "/mcp"), "protected resource metadata", resource.json);

const noToken = await mcp(null, "tools/list");
ok(noToken.status === 401 && /resource_metadata=/.test(noToken.headers.get("www-authenticate") ?? ""), "/mcp without a token: 401 with where to sign in", noToken.status);

const key = b64url(randomBytes(24));
const session = await signIn(key);
ok(session.registered.status === 201 && !!session.clientId, "a client registers", session.registered.json);
const page = await call("GET", `/mcp/oauth/authorize?response_type=code&client_id=${encodeURIComponent(session.clientId)}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=abc&code_challenge_method=S256&state=s1`);
ok(page.status === 200 && page.text.includes("to use Kurviq?"), "the approval page asks the user", page.status);
ok(!!session.code, "Allow gives a code for the client", session.approved.json);
ok(session.tokens.status === 200 && !!session.tokens.json?.access_token && !!session.tokens.json?.refresh_token, "the code gives tokens", session.tokens.json);
const reused = await session.exchange();
ok(reused.status === 400 && reused.json?.error === "invalid_grant", "a code is good once", reused.json);
const foreign = await call("POST", "/oauth/approve", { headers: { "Content-Type": "application/json", Origin: "https://evil.example" }, body: "{}" });
ok(foreign.status === 403, "Allow from another site is refused", foreign.status);
const token = session.tokens.json?.access_token;

// ---- without a tab: tool calls say so
const closed = await mcp(token, "tools/call", { name: "app_status", arguments: {} });
ok(closed.status === 200 && /could not reach the user's browser/.test(toolText(closed)), "no tab open: the agent is told", toolText(closed));

// ---- the tab connects
const strangerPath = `/live/${b64url(randomBytes(24))}`;
const strangerHeaders = await signed("GET", strangerPath);
const stranger = await new Promise((resolve) => {
  const ws = new WebSocket(BASE.replace(/^http/, "ws") + strangerPath, { headers: { Origin: "https://evil.example", ...strangerHeaders } });
  ws.once("unexpected-response", (_req, res) => resolve(res.statusCode));
  ws.once("open", () => {
    ws.close();
    resolve("opened");
  });
  ws.once("error", (error) => resolve(error.message));
});
ok(stranger === 403, "a tab socket from another site is refused", stranger);
const tab = await openTab(key);
ok(tab.ws.readyState === WebSocket.OPEN, "the tab's socket opens");
tab.ws.send("ping");
await new Promise((resolve) => setTimeout(resolve, 300));
ok(tab.seen.includes("pong"), "keepalive ping is answered", tab.seen);

const list = await mcp(token, "tools/list");
const names = list.json?.result?.tools?.map((tool) => tool.name) ?? [];
ok(names.includes("app_status") && names.includes("edit_scene") && names.includes("create_view") && names.includes("read_me"), "tools/list has Kurviq's and the upstream tools", names.length);

const status = await mcp(token, "tools/call", { name: "app_status", arguments: {} });
const statusText = toolText(status);
ok(status.json?.result && !status.json.result.isError && /"connected": ?true/.test(statusText) && /ok: edits and pictures are answered/.test(statusText), "app_status is answered by the tab", statusText.slice(0, 300));
ok(tab.seen.includes("status") && tab.seen.includes("ping"), "the tab got the commands", tab.seen);

const scenes = await mcp(token, "tools/call", { name: "list_scenes", arguments: {} });
ok(/e2e scene/.test(toolText(scenes)) && !scenes.json?.result?.isError, "list_scenes reads through the tab", toolText(scenes).slice(0, 300));

const readMe = await mcp(token, "tools/call", { name: "read_me", arguments: {} });
const uploadUrl = /(https?:\/\/[^\s"'`)]+\/mcp\/upload\/[^\s"'`)]+)/.exec(toolText(readMe))?.[1];
ok(!!uploadUrl && sameAddress(uploadUrl.replace(/\/upload\/.*$/, "/upload/"), "/mcp/upload/"), "read_me names the upload address", uploadUrl);
if (uploadUrl) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10"/></svg>`;
  const uploaded = await call("POST", new URL(uploadUrl).pathname, { headers: { "Content-Type": "image/svg+xml" }, body: svg });
  ok(uploaded.status === 200 && /^[0-9a-f]{40}$/.test(uploaded.json?.fileId ?? ""), "an image upload reaches the tab", uploaded.json);
  const notImage = await call("POST", new URL(uploadUrl).pathname, { body: "hello" });
  ok(notImage.status === 415, "not an image: refused", notImage.status);
}
const badUpload = await call("POST", "/mcp/upload/not-a-token", { body: "x" });
ok(badUpload.status === 404, "an unknown upload address: 404", badUpload.status);

const refreshed = await session.refresh(session.tokens.json?.refresh_token);
ok(refreshed.status === 200 && !!refreshed.json?.access_token, "the refresh token gives new tokens", refreshed.json);
const again = await mcp(refreshed.json?.access_token, "tools/call", { name: "app_status", arguments: {} });
ok(/"connected": ?true/.test(toolText(again)), "the refreshed token works");
const legacy = await mcp(null, "tools/call", { name: "app_status", arguments: {} }).then(() => call("POST", `/mcp/${key}`, { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "app_status" } }) }));
ok(/old Kurviq link/.test(JSON.stringify(legacy.json)), "the old link with the key is refused with an explanation", legacy.status);

// ---- the tab goes: a command in flight hears it at once
tab.ws.close();
await new Promise((resolve) => setTimeout(resolve, 300));
const gone = await mcp(token, "tools/call", { name: "app_status", arguments: {} });
ok(/could not reach the user's browser/.test(toolText(gone)), "the tab closed: the agent is told", toolText(gone).slice(0, 200));

// ---- sign out everywhere ends the agents a signed-in browser allowed (server, with database access)
if (SERVER && process.env.DATABASE_URL) {
  const postgres = require("postgres");
  const sql = postgres(process.env.DATABASE_URL, { onnotice: () => {} });
  const sub = `agent-e2e-${Date.now()}`;
  const email = `${sub}@example.com`;
  const [user] = await sql`insert into users (google_sub, email, email_verified, name) values (${sub}, ${email}, true, 'Agent E2E') returning id`;
  const sessionToken = b64url(randomBytes(32));
  await sql`insert into sessions (id_hash, user_id, kind, sealed_refresh_token, expires_at)
            values (${createHash("sha256").update(sessionToken).digest()}, ${user.id}, 'web', 'v1.unused.unused', now() + interval '1 day')`;
  const cookieName = ORIGIN.startsWith("https:") ? "__Host-kq" : "kq";
  const key2 = b64url(randomBytes(24));
  const bound = await signIn(key2, `${cookieName}=${sessionToken}`);
  // the same browser's tab signed out: an agent of the account doesn't reach it, an agent allowed signed out does
  const signedOutTab = await openTab(key2);
  const mismatch = await mcp(bound.tokens.json?.access_token, "tools/call", { name: "app_status", arguments: {} });
  ok(/another account than the one that allowed this agent/.test(toolText(mismatch)), "an agent of the account doesn't reach a signed-out tab", toolText(mismatch).slice(0, 200));
  const signedOutAgent = await signIn(key2);
  const outReaches = await mcp(signedOutAgent.tokens.json?.access_token, "tools/call", { name: "app_status", arguments: {} });
  ok(/"connected": ?true/.test(toolText(outReaches)), "an agent allowed signed out reaches the signed-out tab", toolText(outReaches).slice(0, 200));
  signedOutTab.ws.close();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const tab2 = await openTab(key2, `${cookieName}=${sessionToken}`, sub);
  // a tab that thinks it is signed in while its session is gone (expired, revoked elsewhere), or the other way round: refused
  const disagree = await openTab(key2, undefined, sub).then((one) => {
    one.ws.close();
    return "opened";
  }, (error) => error.message);
  ok(/409/.test(disagree), "a tab expecting an account its session doesn't have is refused (409)", disagree);
  const disagree2 = await openTab(key2, `${cookieName}=${sessionToken}`, "signed-out").then((one) => {
    one.ws.close();
    return "opened";
  }, (error) => error.message);
  ok(/409/.test(disagree2), "a tab expecting to be signed out while its session is signed in is refused (409)", disagree2);
  const outMiss = await mcp(signedOutAgent.tokens.json?.access_token, "tools/call", { name: "app_status", arguments: {} });
  ok(/another account than the one that allowed this agent/.test(toolText(outMiss)), "an agent allowed signed out doesn't reach a signed-in tab", toolText(outMiss).slice(0, 200));
  const before = await mcp(bound.tokens.json?.access_token, "tools/call", { name: "app_status", arguments: {} });
  ok(/"connected": ?true/.test(toolText(before)), "an agent allowed by a signed-in browser works", toolText(before).slice(0, 200));
  await sql`update users set agent_epoch = agent_epoch + 1 where id = ${user.id}`;
  const after = await mcp(bound.tokens.json?.access_token, "tools/call", { name: "app_status", arguments: {} });
  ok(after.status === 401 && after.json?.error === "invalid_token", "after sign out everywhere its token is refused", after.status);
  const refreshAfter = await bound.refresh(bound.tokens.json?.refresh_token);
  ok(refreshAfter.status === 400 && refreshAfter.json?.error === "invalid_grant", "and so is its refresh token", refreshAfter.json);
  const unbound = await mcp(token, "tools/list");
  ok(unbound.status === 200, "an agent allowed signed out is not affected", unbound.status);
  tab2.ws.close();
  await sql`delete from users where id = ${user.id}`;
  await sql.end();
}

// ---- through the Worker with the fake Google (any SERVER_STATE): sign out everywhere from another browser ends
// the agent a signed-in browser allowed, its refresh token and upload address too; an agent allowed signed out stays
/** a cookie jar for one browser */
const jarOf = () => {
  const jar = {};
  return {
    cookie: () => Object.entries(jar).map(([name, value]) => `${name}=${value}`).join("; "),
    take(res) {
      for (const line of res.headers.getSetCookie()) {
        const [pair] = line.split(";");
        const at = pair.indexOf("=");
        if (/Max-Age=0/i.test(line)) {
          delete jar[pair.slice(0, at)];
        } else {
          jar[pair.slice(0, at)] = pair.slice(at + 1);
        }
      }
    },
  };
};
/** a browser signed in with the fake Google as `email` (null: this Worker has no fake Google) */
const browserSignIn = async (email) => {
  const jar = jarOf();
  let res = await fetch(`${BASE}/auth/login?return=/`, { redirect: "manual" }); // NOSONAR S7044: the test's own server under test
  jar.take(res);
  let location = res.headers.get("Location");
  if (!location || new URL(location, BASE).origin !== new URL(BASE).origin) {
    return null;
  }
  for (let i = 0; i < 8 && location; i++) {
    const next = new URL(location, BASE);
    if (next.origin !== new URL(BASE).origin) {
      break;
    }
    if (next.pathname.endsWith("/oauth/authorize")) {
      next.pathname = next.pathname.replace("authorize", "approve");
      next.searchParams.set("email", email);
    }
    res = await fetch(next, { redirect: "manual", headers: { Cookie: jar.cookie() } }); // NOSONAR S9382, S7044: the sign-in's redirects in order, against the server under test
    jar.take(res);
    location = res.headers.get("Location");
    // (a second sign-in of the account asks Google again: back to the authorize page)
    if (next.pathname === "/auth/callback" && !(location ?? "").includes("/oauth/authorize")) {
      break;
    }
  }
  return jar;
};
if (!SERVER) {
  const email = `everywhere${Date.now() % 100000}@example.com`;
  const web1 = await browserSignIn(email);
  const web2 = web1 && (await browserSignIn(email));
  if (web1 && web2) {
    const key3 = b64url(randomBytes(24));
    const bound = await signIn(key3, web1.cookie());
    const tab3 = await openTab(key3, web1.cookie(), email);
    const before = await mcp(bound.tokens.json?.access_token, "tools/call", { name: "app_status", arguments: {} });
    ok(/"connected": ?true/.test(toolText(before)), "Worker: an agent allowed by a signed-in browser works", toolText(before).slice(0, 200));
    const readMe3 = await mcp(bound.tokens.json?.access_token, "tools/call", { name: "read_me", arguments: {} });
    const upload3 = /(https?:\/\/[^\s"'`)]+\/mcp\/upload\/[^\s"'`)]+)/.exec(toolText(readMe3))?.[1];
    const everywhere = await call("POST", "/auth/logout-all", { headers: { Origin: ORIGIN, "Content-Type": "application/json", Cookie: web2.cookie() }, body: "{}" });
    ok(everywhere.status === 200, "Worker: sign out everywhere from another browser", everywhere.json ?? everywhere.text.slice(0, 200));
    // other isolates see the new epoch within a few seconds (cached per isolate); wrangler dev has one
    const after = await mcp(bound.tokens.json?.access_token, "tools/call", { name: "app_status", arguments: {} });
    ok(after.status === 401 && after.json?.error === "invalid_token", "Worker: after sign out everywhere the agent's token is refused", { status: after.status, body: after.text.slice(0, 200) });
    const refreshAfter = await bound.refresh(bound.tokens.json?.refresh_token);
    ok(refreshAfter.status === 400 && refreshAfter.json?.error === "invalid_grant", "Worker: and so is its refresh token", refreshAfter.json);
    if (upload3) {
      const uploadAfter = await call("POST", new URL(upload3).pathname, { headers: { "Content-Type": "image/svg+xml" }, body: "<svg xmlns='http://www.w3.org/2000/svg'/>" });
      ok(uploadAfter.status === 404, "Worker: and its upload address", uploadAfter.status);
    }
    const unbound = await mcp(token, "tools/list");
    ok(unbound.status === 200, "Worker: an agent allowed signed out is not affected", unbound.status);
    const web3 = await browserSignIn(email);
    const again = await signIn(b64url(randomBytes(24)), web3.cookie());
    ok(again.tokens.status === 200 && (await mcp(again.tokens.json?.access_token, "tools/list")).status === 200, "Worker: signed in again, a newly allowed agent works", again.tokens.json);
    tab3.ws.close();
  } else {
    console.log("(no fake Google on this Worker: sign out everywhere through the Worker not checked)");
  }
}

console.log(failures ? `\n${failures} FAILED` : "\nall good");
process.exit(failures ? 1 : 0);
