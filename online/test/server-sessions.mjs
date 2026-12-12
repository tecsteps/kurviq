// Phase 6 sessions end to end: `wrangler dev` (fake Google, SERVER_STATE on)
// in front of a Kurviq server with sign-in configured. Signs in on Kurviq's
// pages (cookie) and as a local install (token in the fragment), checks the
// cookie's attributes, the token answers, a sign-in sealed by the Worker before
// phase 6 taken over (cookie and local install), sign out (one browser) and
// sign out everywhere (every session, the install's too, ends). With SERVER
// (the server's own address), EDGE_SECRET and DATABASE_URL also: a session a
// Worker isolate still has cached after "sign out everywhere" (signed by the
// Worker with the session's sign-in time) is refused by the server, for
// requests and live sockets alike (code review round 2).
//
//   server: DATABASE_URL=… EDGE_SECRET=test-secret-123 PORT=18180 GOOGLE_API_BASE=http://localhost:8890/fake-google \
//           PUBLIC_ORIGIN=http://localhost:8890 COOKIE_KEY=<online/.dev.vars> DRIVE_TOKEN_KEY=<32 bytes b64> \
//           GOOGLE_CLIENT_SECRET=fake-secret node dist/server.mjs
//   Worker: npx wrangler dev --port 8890 --var CLOUD_SCENES:on --var CLOUD_ORIGIN:http://localhost:18180 \
//           --var EDGE_SECRET:test-secret-123 --var SERVER_STATE:on --var DEV_ORIGIN:http://localhost:8890
//   BASE=http://localhost:8890 COOKIE_KEY=<the same> node online/test/server-sessions.mjs
import { readFileSync } from "node:fs";

const B = process.env.BASE ?? "http://localhost:8890";
const COOKIE_KEY = process.env.COOKIE_KEY;
// the OAuth client the Worker signed in with before phase 6, which the server's GOOGLE_CLIENT_ID must be (D21): a refresh token is bound to its client
const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || JSON.parse(readFileSync(new URL("../google.json", import.meta.url), "utf8")).clientId;
const RUN = Date.now() % 100000;
const LOCAL = "http://localhost:5599";
let failures = 0;
const ok = (cond, what, extra) => {
  const detail = cond || extra === undefined ? "" : ` -> ${JSON.stringify(extra).slice(0, 400)}`;
  console.log(`${cond ? "PASS" : "FAIL"} ${what}${detail}`);
  if (!cond) failures++;
};

const jarOf = () => {
  const jar = {};
  const raw = [];
  return {
    jar,
    raw,
    cookie: () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; "),
    take(res) {
      for (const c of res.headers.getSetCookie()) {
        raw.push(c);
        const [kv] = c.split(";");
        const i = kv.indexOf("=");
        if (/Max-Age=0/.test(c)) delete jar[kv.slice(0, i)];
        else jar[kv.slice(0, i)] = kv.slice(i + 1);
      }
    },
  };
};

/** through Google's (fake) consent: the redirect chain from /auth/login; the last Location */
const signIn = async (email, path) => {
  const jar = jarOf();
  let res = await fetch(`${B}${path}`, { redirect: "manual" });
  jar.take(res);
  let loc = res.headers.get("Location");
  for (let i = 0; i < 8 && loc; i++) {
    const u = new URL(loc, B);
    if (u.origin !== B) break;
    if (u.pathname.endsWith("/oauth/authorize")) {
      u.pathname = u.pathname.replace("authorize", "approve");
      u.searchParams.set("email", email);
    }
    res = await fetch(u, { redirect: "manual", headers: { Cookie: jar.cookie() } }); // NOSONAR S9382: the OAuth redirects in order
    jar.take(res);
    loc = res.headers.get("Location");
    if (u.pathname === "/auth/callback" && !(loc ?? "").includes("/oauth/authorize")) break;
  }
  return { jar, location: loc };
};

const post = async (path, { jar, origin = B, body } = {}) => {
  const res = await fetch(`${B}${path}`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", ...(jar ? { Cookie: jar.cookie() } : {}) },
    body: JSON.stringify(body ?? {}),
  });
  jar?.take(res);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
};

// 1. Kurviq's pages
const anna = `anna${RUN}@example.com`;
const web = await signIn(anna, "/auth/login?return=/");
ok(/google=connected/.test(web.location ?? ""), "sign-in comes back connected", web.location);
const set = web.jar.raw.find((c) => c.startsWith("kq="));
ok(!!set && /HttpOnly/.test(set) && /SameSite=Lax/.test(set) && /Path=\//.test(set) && /Max-Age=2592000/.test(set), "the session cookie: HttpOnly, SameSite=Lax, Path=/, 30 days", set);
ok(/^[A-Za-z0-9_-]{43}$/.test(web.jar.jar.kq ?? ""), "the cookie holds a random 256-bit token (base64url)", web.jar.jar.kq);
ok(!web.jar.jar.kq_google, "no sealed Google cookie any more");
const token = await post("/auth/token", { jar: web.jar });
ok(token.status === 200 && token.json?.user?.email === anna && typeof token.json?.token === "string", "/auth/token answers with a Google access token", token.json);
ok((await post("/auth/token", { jar: web.jar, origin: "https://evil.example" })).status === 403, "/auth/token from another site: refused");
const me = await fetch(`${B}/api/scenes/me`, { headers: { Cookie: web.jar.cookie() } }).then((r) => r.json());
ok(me.user?.email === anna, "the Worker's cloud proxy knows the session (asked the server)", me);

// 2. the local install
const state = "s".repeat(20);
const localReturn = encodeURIComponent(`${LOCAL}/x`);
const local = await signIn(anna, `/auth/login?return=${localReturn}&state=${state}`);
const fragment = new URLSearchParams(new URL(local.location ?? `${LOCAL}/`).hash.slice(1));
const installToken = fragment.get("session");
ok(fragment.get("kurviq-google") === "connected" && fragment.get("kurviq-state") === state && /^[A-Za-z0-9_-]{43}$/.test(installToken ?? ""), "the local install gets its session token in the fragment", local.location);
const installAnswer = await post("/auth/token", { origin: LOCAL, body: { session: installToken } });
ok(installAnswer.status === 200 && installAnswer.json?.user?.email === anna, "the install's token works from its page", installAnswer.json);
ok((await post("/auth/token", { origin: "http://localhost:5600", body: { session: installToken } })).json?.connected === false, "and not from another local page");

// 3. sign-ins sealed by the Worker before phase 6 are taken over
if (COOKIE_KEY) {
  const enc = new TextEncoder();
  const seal = async (value, purpose) => {
    const key = await crypto.subtle.importKey("raw", Buffer.from(COOKIE_KEY, "base64"), "AES-GCM", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(purpose) }, key, enc.encode(JSON.stringify(value))));
    return `${Buffer.from(iv).toString("base64url")}.${Buffer.from(data).toString("base64url")}`;
  };
  // a refresh token straight from the fake Google
  const ben = `ben${RUN}@example.com`;
  const approve = new URL(`${B}/fake-google/oauth/approve`);
  for (const [k, v] of Object.entries({ client_id: CLIENT_ID, redirect_uri: `${B}/cb`, response_type: "code", scope: "openid email profile https://www.googleapis.com/auth/drive.file", access_type: "offline", prompt: "consent", state: "x", email: ben })) approve.searchParams.set(k, v);
  const code = new URL((await fetch(approve, { redirect: "manual" })).headers.get("Location")).searchParams.get("code");
  const grant = await fetch(`${B}/fake-google/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: CLIENT_ID, client_secret: "fake-secret", redirect_uri: `${B}/cb` }),
  }).then((r) => r.json());
  ok(!!grant.refresh_token, "(a refresh token from the fake Google)", grant);
  const legacy = { a: "old", ae: Date.now() + 3_600_000, r: grant.refresh_token, user: { email: ben, name: "Ben", avatarUrl: null }, drive: true, iat: Date.now() - 1000 };
  const old = jarOf();
  old.jar.kq_google = await seal(legacy, "kq_google");
  const taken = await post("/auth/token", { jar: old });
  ok(taken.status === 200 && taken.json?.user?.email === ben, "a sealed cookie from before: signed in", taken.json);
  ok(/^[A-Za-z0-9_-]{43}$/.test(old.jar.kq ?? "") && !old.jar.kq_google, "it became a session (cookie kq), the sealed cookie is deleted", old.jar);
  const sealedLocal = await seal({ ...legacy, lo: LOCAL, exp: Date.now() + 86_400_000 }, "kq_google_local");
  const takenLocal = await post("/auth/token", { origin: LOCAL, body: { session: sealedLocal } });
  ok(takenLocal.json?.user?.email === ben && /^[A-Za-z0-9_-]{43}$/.test(takenLocal.json?.session ?? ""), "a local install's sealed session: a session token in exchange", takenLocal.json);
  ok((await post("/auth/token", { origin: LOCAL, body: { session: takenLocal.json?.session } })).json?.user?.email === ben, "which works from then on");
} else {
  console.log("SKIP takeover of sealed sign-ins (COOKIE_KEY not given)");
}

// 4. sign out (this browser only)
const second = await signIn(anna, "/auth/login?return=/");
ok((await post("/auth/logout", { jar: second.jar })).json?.ok === true && !second.jar.jar.kq, "sign out: the cookie goes");
ok((await post("/auth/token", { jar: { cookie: () => `kq=${second.jar.raw.find((c) => c.startsWith("kq=") && !/Max-Age=0/.test(c))?.split(";")[0].slice(3)}`, take() {} } })).json?.connected === false, "and the session is over on the server");
ok((await post("/auth/token", { jar: web.jar })).json?.user?.email === anna, "the other browser stays signed in");

// 4b. sign out on one device closes that device's live scene socket at once (the Worker signs the session's id, round 3)
{
  const { createRequire } = await import("node:module");
  const WebSocket = createRequire(new URL("../server/package.json", import.meta.url))("ws");
  const dora = await signIn(`dora${RUN}@example.com`, "/auth/login?return=/");
  const made = await post("/api/scenes", { jar: dora.jar, body: { name: `Logout ${RUN}` } });
  ok(made.status === 201 && typeof made.json?.id === "string", "(a cloud scene to be live in)", made.json ?? made.text.slice(0, 200));
  const ws = new WebSocket(`${B.replace(/^http/, "ws")}/api/scenes/${made.json?.id}/live`, { headers: { Origin: B, Cookie: dora.jar.cookie() } });
  const closed = new Promise((resolve) => ws.once("close", (code) => resolve(code)));
  const init = await new Promise((resolve) => {
    ws.once("open", () => ws.send(JSON.stringify({ t: "hello", v: 1 })));
    ws.on("message", (raw) => JSON.parse(raw.toString()).t === "init" && resolve(true));
    ws.once("error", () => resolve(false));
    ws.once("unexpected-response", () => resolve(false));
    setTimeout(() => resolve(false), 5_000);
  });
  ok(init, "(the device's live socket is in the scene)");
  const startedAt = Date.now();
  ok((await post("/auth/logout", { jar: dora.jar })).json?.ok === true, "sign out on that device");
  const code = await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve("still open"), 3_000))]);
  ok(code === 4401, `its live socket closes at once with 4401 (${Date.now() - startedAt} ms)`, code);
  ws.terminate();
}

// 5. sign out everywhere
const everywhere = await post("/auth/logout-all", { jar: web.jar });
ok(everywhere.status === 200 && everywhere.json?.revokedAtGoogle === true, "sign out everywhere: done, revoked at Google", everywhere.json);
const after = await post("/auth/token", { jar: { cookie: () => `kq=${web.jar.raw.find((c) => c.startsWith("kq=") && !/Max-Age=0/.test(c))?.split(";")[0].slice(3)}`, take() {} } });
ok(after.json?.connected === false, "Kurviq's pages: signed out", after.json);
ok((await post("/auth/token", { origin: LOCAL, body: { session: installToken } })).json?.connected === false, "the local install's session ended too");

// 6. a session another Worker isolate still has cached (10 s) after sign out everywhere: the server refuses it
if (process.env.SERVER && process.env.EDGE_SECRET && process.env.DATABASE_URL) {
  const { createRequire } = await import("node:module");
  const require = createRequire(new URL("../server/package.json", import.meta.url));
  const postgres = require("postgres");
  const http = await import("node:http");
  const sql = postgres(process.env.DATABASE_URL, { onnotice: () => {} });
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(process.env.EDGE_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  /** the headers the Worker adds (online/server/src/edge.ts signEdge) */
  const edge = async (method, path, user) => {
    const ts = String(Date.now());
    const encoded = Buffer.from(JSON.stringify(user)).toString("base64url");
    const sig = Buffer.from(await crypto.subtle.sign("HMAC", key, enc.encode(`kurviq-edge-v1\n${ts}\n${method}\n${path}\n${encoded}\n127.0.0.1`))).toString("hex");
    return { "x-kurviq-user": encoded, "x-kurviq-ts": ts, "x-kurviq-ip": "127.0.0.1", "x-kurviq-sig": sig };
  };
  const carol = `carol${RUN}@example.com`;
  const browser = await signIn(carol, "/auth/login?return=/");
  const [row] = await sql`select u.google_sub, s.created_at from sessions s join users u on u.id = s.user_id where u.email = ${carol} order by s.created_at desc limit 1`;
  const cached = { sub: row.google_sub, email: carol, name: null, avatar: null, verified: true, signedInAt: row.created_at.getTime() };
  const me = async (user) => (await fetch(`${process.env.SERVER}/api/scenes/me`, { headers: await edge("GET", "/api/scenes/me", user) })).status; // NOSONAR S7044: the server under test
  /** a live socket's upgrade straight to the server: its HTTP status (101: let in) */
  const upgrade = async (user) => {
    const path = `/api/scenes/${crypto.randomUUID()}/live`;
    const headers = { ...(await edge("GET", path, user)), Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64") };
    return new Promise((resolve) => {
      const req = http.request(`${process.env.SERVER}${path}`, { headers });
      req.on("response", (res) => resolve(res.statusCode));
      req.on("upgrade", (res, socket) => {
        socket.destroy();
        resolve(res.statusCode);
      });
      req.on("error", () => resolve(0));
      req.end();
    });
  };
  ok((await me(cached)) === 200, "(the session as the Worker signs it: the server takes it)");
  ok((await post("/auth/logout-all", { jar: browser.jar })).status === 200, "sign out everywhere");
  ok((await me(cached)) === 401, "a session another isolate still had cached: refused by the server");
  ok((await upgrade(cached)) === 401, "and its live socket is refused at the upgrade (before: let in until the scene check)");
  const again = await signIn(carol, "/auth/login?return=/");
  const [fresh] = await sql`select s.created_at from sessions s join users u on u.id = s.user_id where u.email = ${carol} order by s.created_at desc limit 1`;
  ok((await me({ ...cached, signedInAt: fresh.created_at.getTime() })) === 200 && !!again.jar.jar.kq, "a sign-in made since works");
  // the session's id the Worker signs (round 3): a socket of a session that ended is refused at the upgrade, even with a fresh sign-in time
  const [live] = await sql`select encode(s.id_hash, 'hex') as sid from sessions s join users u on u.id = s.user_id where u.email = ${carol} order by s.created_at desc limit 1`;
  const freshUser = { ...cached, signedInAt: fresh.created_at.getTime() };
  ok((await upgrade({ ...freshUser, sid: "0".repeat(64) })) === 401, "a live socket of a session that ended (cached by a Worker isolate): refused at the upgrade");
  ok((await upgrade({ ...freshUser, sid: live.sid })) === 404, "one of a session that still exists gets as far as the scene check (404: no such scene)");
  await sql.end();
} else {
  console.log("SKIP a session cached by the Worker after sign out everywhere (SERVER, EDGE_SECRET, DATABASE_URL not given)");
}

console.log(failures ? `${failures} FAILED` : "all good");
process.exit(failures ? 1 : 0);
