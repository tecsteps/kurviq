// Kurviq cloud scenes through the Worker (online/worker/cloud.ts): an
// end-to-end test of `wrangler dev` (fake Google) in front of a running
// Kurviq server (online/server). It signs in, checks the flag, creates and
// reads a scene, joins its room over the Worker's WebSocket, and that
// strangers and other sites are refused.
//
//   Postgres + server: see docs/server/RUNBOOK.md ("Local development"), EDGE_SECRET=test-secret-123 PORT=18080
//   cd online && KURVIQ_FAKE_GOOGLE=1 KURVIQ_DEV_PORT=8790 node dev-vars.mjs && node build-worker.mjs \
//     && npx wrangler dev --port 8790 --var CLOUD_SCENES:on --var CLOUD_ORIGIN:http://localhost:18080 --var EDGE_SECRET:test-secret-123
//   BASE=http://localhost:8790 node online/test/cloud-proxy.mjs
import { createRequire } from "node:module";

// ws is a dependency of the server (online/server), not of the Worker's tooling
const WebSocket = createRequire(new URL("../server/package.json", import.meta.url))("ws");

const B = process.env.BASE ?? "http://localhost:8790";
const RUN = Date.now() % 100000;
let failures = 0;
const ok = (cond, what, extra) => {
  const detail = cond || extra === undefined ? "" : ` -> ${JSON.stringify(extra).slice(0, 400)}`;
  console.log(`${cond ? "PASS" : "FAIL"} ${what}${detail}`);
  if (!cond) failures++;
};

/** a sign-in through /auth/login with the fake OAuth: the cookie jar */
const login = async (email) => {
  const jar = {};
  const cookie = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
  const take = (res) => {
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      if (/Max-Age=0/.test(c)) delete jar[kv.slice(0, i)];
      else jar[kv.slice(0, i)] = kv.slice(i + 1);
    }
  };
  let res = await fetch(`${B}/auth/login?return=/`, { redirect: "manual" });
  take(res);
  let loc = res.headers.get("Location");
  for (let i = 0; i < 8 && loc; i++) {
    const u = new URL(loc, B);
    if (u.pathname.endsWith("/oauth/authorize")) {
      u.pathname = u.pathname.replace("authorize", "approve");
      u.searchParams.set("email", email);
    }
    res = await fetch(u, { redirect: "manual", headers: { Cookie: cookie() } }); // NOSONAR S9382: the OAuth redirects in order
    take(res);
    loc = res.headers.get("Location");
    if (u.pathname === "/auth/callback" && loc && !new URL(loc, B).pathname.includes("authorize")) break;
  }
  return { email, cookie };
};

const call = async (user, method, path, body, origin = B) => {
  const init = { method, headers: { ...(user ? { Cookie: user.cookie() } : {}), Origin: origin, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined };
  const res = await fetch(`${B}${path}`, init); // NOSONAR S7044 S8476: test client of the local dev server, paths are the test's own
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, version: res.headers.get("X-Kurviq-Version") };
};

const anna = await login(`anna${RUN}@example.com`);
const ben = await login(`ben${RUN}@example.com`);

const me = await call(anna, "GET", "/api/scenes/me");
ok(me.json?.enabled === true && me.json?.user?.email === anna.email, "signed in: cloud scenes on, the account named", me.json);
const out = await call(null, "GET", "/api/scenes/me");
ok(out.json?.signedIn === false && out.json?.enabled === false, "signed out: off", out.json);
ok([401, 404].includes((await call(null, "GET", "/api/scenes")).status), "signed out: no list");

const scene = { type: "excalidraw", version: 2, elements: [{ id: "r1", type: "rectangle", x: 1, y: 2, width: 3, height: 4, version: 1, versionNonce: 1, index: "a0" }], appState: {}, files: {} };
const made = await call(anna, "POST", "/api/scenes", { name: `Proxy ${RUN}`, json: JSON.stringify(scene) });
ok(made.status === 201 && made.json?.version === "1", "a scene is made through the Worker", made.json);
const id = made.json?.id;
ok((await call(anna, "POST", "/api/scenes", { name: `Evil ${RUN}` }, "https://evil.example")).status === 403, "another site can't write");
const read = await call(anna, "GET", `/api/scenes/${id}`);
ok(read.status === 200 && read.version === "1" && read.json?.elements?.[0]?.id === "r1", "read back with its version", read.text);
ok((await call(ben, "GET", `/api/scenes/${id}`)).status === 404, "someone else can't see it");
const forged = await fetch(`${B}/api/scenes`, { headers: { Cookie: ben.cookie(), "x-kurviq-user": Buffer.from(JSON.stringify({ sub: "x", email: anna.email })).toString("base64url") } });
ok(!(await forged.text()).includes(`Proxy ${RUN}`), "a forged identity header is dropped by the Worker");

// the room through the Worker's WebSocket
const ws = new WebSocket(`${B.replace("http", "ws")}/api/scenes/${id}/live`, { headers: { Cookie: anna.cookie(), Origin: B } });
const init = await new Promise((resolve) => {
  ws.on("open", () => ws.send(JSON.stringify({ t: "hello", v: 1 })));
  ws.on("message", (data) => {
    const message = JSON.parse(String(data));
    if (message.t === "init") resolve(message);
  });
  ws.on("error", (error) => resolve({ error: String(error) }));
  ws.on("unexpected-response", (_req, res) => resolve({ status: res.statusCode }));
  setTimeout(() => resolve({ timeout: true }), 5_000);
});
ok(init.t === "init" && init.seq === 1 && init.elements?.length === 1, "joins the room through the Worker", init);
const applied = await new Promise((resolve) => {
  ws.on("message", (data) => {
    const message = JSON.parse(String(data));
    if (message.t === "applied") resolve(message);
  });
  ws.send(JSON.stringify({ t: "update", batch: { id: `b${RUN}`, elements: [{ el: { ...scene.elements[0], x: 50, version: 2 }, base: 1, fields: ["x"] }] } }));
  setTimeout(() => resolve({ timeout: true }), 5_000);
});
ok(applied.seq === 2 && applied.elements?.[0]?.x === 50, "a live change is stored and comes back", applied);
ws.close();
const evil = new WebSocket(`${B.replace("http", "ws")}/api/scenes/${id}/live`, { headers: { Cookie: anna.cookie(), Origin: "https://evil.example" } });
const refused = await new Promise((resolve) => {
  evil.on("unexpected-response", (_req, res) => resolve(res.statusCode));
  evil.on("open", () => resolve("open"));
  evil.on("error", () => resolve("error"));
});
ok(refused === 403, "another site can't open the room", refused);

ok((await call(anna, "DELETE", `/api/scenes/${id}?forever=1`)).status === 200, "deleted");
console.log(failures ? `${failures} FAILED` : "cloud proxy: all good");
process.exit(failures ? 1 : 0);
