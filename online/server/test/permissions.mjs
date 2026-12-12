// The permission matrix over HTTP and the WebSocket (concept, "Testing"):
// every actor of ./permissionMatrix.json × every action, each cell on a scene
// of its own (made for it, so a cell can trash or delete without touching the
// others), against a running server (no Worker; requests signed like the
// Worker signs them). A cell that differs from the table fails, and so does a
// missing or extra action (the table is the same the unit test checks against
// online/server/src/access.ts). Usage:
//   EDGE_SECRET=… SERVER=http://localhost:18080 node online/server/test/permissions.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import WebSocket from "ws";

const SERVER = process.env.SERVER ?? "http://localhost:18080";
const SECRET = process.env.EDGE_SECRET;
const { actors, matrix } = JSON.parse(readFileSync(new URL("./permissionMatrix.json", import.meta.url), "utf8"));

const enc = new TextEncoder();
const keyFor = (secret) => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
const goodKey = await keyFor(SECRET);
const badKey = await keyFor(`${SECRET}-not-it`);
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const RUN = Date.now();

// verified: Google verified the address (invitations bind only then); one owner per cell (the per-account limits on making scenes and adding people)
let owners = 0;
const newOwner = () => ({ sub: `perm-o-${RUN}-${++owners}`, email: `owner${RUN}-${owners}@example.com`, name: "Owner", avatar: null, verified: true });
const ME = { sub: `perm-m-${RUN}`, email: `me${RUN}@example.com`, name: "Me", avatar: null, verified: true };
const THIRD = `third${RUN}@example.com`;

/** the signed headers; expired: signed with another secret (the Worker's signature is refused) */
const headers = async (method, path, user, expired = false) => {
  const ts = String(Date.now());
  const u = user ? Buffer.from(JSON.stringify(user)).toString("base64url") : "";
  const ip = "127.0.0.1";
  const sig = hex(await crypto.subtle.sign("HMAC", expired ? badKey : goodKey, enc.encode(`kurviq-edge-v1\n${ts}\n${method}\n${path}\n${u}\n${ip}`)));
  return { "x-kurviq-user": u, "x-kurviq-ts": ts, "x-kurviq-ip": ip, "x-kurviq-sig": sig };
};

const request = async (method, path, user, { body, expired = false, raw, type } = {}) => {
  const init = { method, headers: await headers(method, path, user, expired) };
  if (raw) {
    init.headers["content-type"] = type;
    init.body = raw;
  } else if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(SERVER + path, init); // NOSONAR S7044: test client of the local server under test
  await res.arrayBuffer();
  return res.status;
};

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const rect = (id, x, version = 1) => ({ id, type: "rectangle", x, y: 0, width: 10, height: 10, version, versionNonce: version, index: `a${id}`, strokeColor: "#000", isDeleted: false });
/** the image element showing img-1 (readers get only images a live element shows) */
const picture = { ...rect("p1", 50), type: "image", fileId: "img-1", status: "saved", scale: [1, 1] };
const sceneJson = (elements, comments = []) => JSON.stringify({ type: "excalidraw", version: 2, elements, appState: { viewBackgroundColor: "#fff" }, files: {}, kurviqComments: comments });

const authorKey = async (email) => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(`kurviq-comment:${email.trim().toLowerCase()}`)));
  return Array.from(digest.slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
};
const commentBy = async (user, id) => {
  const now = Date.now();
  return { id, thread: id, by: { key: await authorKey(user.email), name: user.name }, at: now, u: now, text: "hello", pin: { x: 1, y: 1 } };
};

const ok = (status) => status >= 200 && status < 300;
const as = (method, path, user, body) => ({ method, path, user, body });

/** a fresh scene with an image and a third person added (Read-only), set up for one actor; who acts and how */
const setup = async (actor) => {
  const owner = newOwner();
  const name = `perm ${actor} ${crypto.randomUUID().slice(0, 8)}`;
  const id = await (async () => {
    const path = "/api/scenes";
    const res = await fetch(SERVER + path, { method: "POST", headers: { ...(await headers("POST", path, owner)), "content-type": "application/json" }, body: JSON.stringify({ name, json: sceneJson([rect("r1", 0), picture]) }) }); // NOSONAR S7044: the local server under test
    return (await res.json()).id;
  })();
  assert.ok(id, `scene for ${actor}`);
  assert.equal(await request("PUT", `/api/scenes/${id}/files/img-1`, owner, { raw: PNG, type: "image/png" }), 200);
  assert.equal(await request("POST", `/api/scenes/${id}/members`, owner, { body: { email: THIRD, role: "read" } }), 200);
  const member = (role) => request("POST", `/api/scenes/${id}/members`, owner, { body: { email: ME.email, role } });
  const link = (linkAccess) => request("PATCH", `/api/scenes/${id}/sharing`, owner, { body: { linkAccess } });
  let user = ME;
  let expired = false;
  switch (actor) {
    case "owner":
      user = owner;
      break;
    case "write":
    case "comment":
    case "read":
      await member(actor);
      break;
    case "link-write":
    case "link-comment":
    case "link-read":
      await link(actor.slice(5));
      break;
    case "guest-link":
      await link("read");
      user = null;
      break;
    case "guest":
      user = null;
      break;
    case "removed":
      await member("write");
      assert.equal(await request("DELETE", `/api/scenes/${id}/members?email=${encodeURIComponent(ME.email)}`, owner), 200);
      break;
    case "members-off":
      await member("write");
      assert.equal(await request("PATCH", `/api/scenes/${id}/sharing`, owner, { body: { membersEnabled: false } }), 200);
      break;
    case "read-link-write":
      await member("read");
      await link("write");
      break;
    case "expired":
      await member("write");
      expired = true;
      break;
    default:
      break;
  }
  return { id, user, expired, actingUser: user ?? ME, owner };
};

/** the HTTP actions: the request each makes */
const HTTP = {
  "scene.read": (id) => as("GET", `/api/scenes/${id}`),
  "scene.readVersion": (id) => as("GET", `/api/scenes/${id}?version=1`),
  "scene.save": async (id, who) => as("PUT", `/api/scenes/${id}`, null, { json: sceneJson([rect("r1", 0)], [await commentBy(who, `c-${crypto.randomUUID().slice(0, 12)}`)]), batch: `b-${crypto.randomUUID()}` }),
  "scene.rename": (id) => as("PATCH", `/api/scenes/${id}`, null, { name: `renamed ${crypto.randomUUID().slice(0, 8)}` }),
  "scene.restore": (id) => as("PATCH", `/api/scenes/${id}`, null, { trashed: false }),
  "scene.trash": (id) => as("DELETE", `/api/scenes/${id}`),
  "scene.delete": (id) => as("DELETE", `/api/scenes/${id}?forever=1`),
  "scene.history": (id) => as("GET", `/api/scenes/${id}/history`),
  "scene.changes": (id) => as("GET", `/api/scenes/${id}/changes?since=0`),
  "scene.agentVersion": (id) => as("GET", `/api/scenes/${id}/agent-version`),
  "image.read": (id) => as("GET", `/api/scenes/${id}/files/img-1`),
  "image.write": (id) => ({ method: "PUT", path: `/api/scenes/${id}/files/img-2`, raw: PNG, type: "image/png" }),
  "members.list": (id) => as("GET", `/api/scenes/${id}/members`),
  "members.addLimited": (id) => as("POST", `/api/scenes/${id}/members`, null, { email: `new${RUN}@example.com`, role: "comment" }),
  "members.addWrite": (id) => as("POST", `/api/scenes/${id}/members`, null, { email: `new${RUN}@example.com`, role: "write" }),
  "members.change": (id) => as("POST", `/api/scenes/${id}/members`, null, { email: THIRD, role: "comment" }),
  "members.remove": (id) => as("DELETE", `/api/scenes/${id}/members?email=${encodeURIComponent(THIRD)}`),
  "sharing.change": (id) => as("PATCH", `/api/scenes/${id}/sharing`, null, { membersEnabled: true }),
  "reads.read": (id) => as("GET", `/api/scenes/${id}/reads`),
  "reads.write": (id) => as("PUT", `/api/scenes/${id}/reads`, null, { threads: { "thread-abc1": 5 } }),
  "public.read": (id) => as("GET", `/api/scenes/${id}/public`),
  "shortLink.read": (id) => as("GET", `/api/scenes/${id}/short-link`),
  "shortLink.change": (id) => as("PUT", `/api/scenes/${id}/short-link`, null, { name: `t-${id.slice(0, 8)}-${crypto.randomUUID().slice(0, 6)}` }),
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** a socket into the scene's room (null: refused), with what it receives */
const socket = async (id, user, expired = false, { hello = true } = {}) => {
  const path = `/api/scenes/${id}/live`;
  const ws = new WebSocket(SERVER.replace("http", "ws") + path, { headers: await headers("GET", path, user, expired) }); // NOSONAR S7044: the local server under test
  const inbox = [];
  const closed = { code: 0 }; // 0: still open, else the close code
  ws.on("message", (data) => inbox.push(JSON.parse(data.toString())));
  ws.on("close", (code) => (closed.code = code));
  const opened = await new Promise((resolve) => {
    ws.on("open", () => resolve(true));
    ws.on("error", () => resolve(false));
    ws.on("unexpected-response", () => resolve(false));
  });
  if (!opened) {
    return null;
  }
  const me = { ws, inbox, closed, send: (message) => ws.send(JSON.stringify(message)) };
  if (hello) {
    await sayHello(me);
  }
  return me;
};

const sayHello = async (me) => {
  me.send({ t: "hello", v: 1 });
  for (let i = 0; i < 50 && !me.inbox.some((m) => m.t === "init") && me.closed.code === 0; i++) {
    await sleep(20); // NOSONAR S9382: waiting for the room's init
  }
};

const waitFor = async (inbox, check, ms = 600) => {
  for (let waited = 0; waited < ms; waited += 20) {
    const found = inbox.find(check);
    if (found) {
      return found;
    }
    await sleep(20); // NOSONAR S9382: polling the inbox
  }
  return null;
};

/** the message kinds: what the actor sends, and how it shows that the room took it */
const MESSAGES = {
  "live.join": async () => true,
  "msg.update": async (me) => {
    me.send({ t: "update", batch: { id: `u-${crypto.randomUUID()}`, elements: [{ el: rect("r1", 50, 2), base: 1, fields: ["x"] }] } });
    return !!(await waitFor(me.inbox, (m) => m.t === "ack"));
  },
  "msg.comment": async (me, _other, who) => {
    me.send({ t: "update", batch: { id: `c-${crypto.randomUUID()}`, doc: { kurviqComments: [await commentBy(who, `c-${crypto.randomUUID().slice(0, 12)}`)] } } });
    return !!(await waitFor(me.inbox, (m) => m.t === "ack"));
  },
  "msg.preview": async (me, other) => {
    me.send({ t: "preview", elements: [rect("p1", 5)] });
    return !!(await waitFor(other.inbox, (m) => m.t === "presence" && m.updates.some((u) => u.preview)));
  },
  "msg.pointer": async (me, other) => {
    me.send({ t: "pointer", x: 3, y: 4 });
    return !!(await waitFor(other.inbox, (m) => m.t === "presence" && m.updates.some((u) => u.pointer)));
  },
  "msg.selection": async (me, other) => {
    me.send({ t: "selection", ids: ["r1"] });
    return !!(await waitFor(other.inbox, (m) => m.t === "presence" && m.updates.some((u) => u.selection)));
  },
  "msg.state": async (me, other) => {
    me.send({ t: "state", s: "idle" });
    return !!(await waitFor(other.inbox, (m) => m.t === "presence" && m.updates.some((u) => u.state)));
  },
  "msg.viewport": async (me, other) => {
    me.send({ t: "viewport", x: 0, y: 0, width: 100, height: 100, zoom: 1 });
    return !!(await waitFor(other.inbox, (m) => m.t === "presence" && m.updates.some((u) => u.viewport)));
  },
  "msg.ping": async (me) => {
    me.send({ t: "ping" });
    return !!(await waitFor(me.inbox, (m) => m.t === "pong"));
  },
};

assert.deepEqual(Object.keys(matrix).sort((a, b) => a.localeCompare(b)), [...Object.keys(HTTP), ...Object.keys(MESSAGES)].sort((a, b) => a.localeCompare(b)), "every action of the table has a request here");

const cell = async (actor, action) => {
  const { id, user, expired, actingUser, owner } = await setup(actor);
  if (HTTP[action]) {
    const call = await HTTP[action](id, actingUser);
    return ok(await request(call.method, call.path, user, { body: call.body, raw: call.raw, type: call.type, expired }));
  }
  const me = await socket(id, user, expired);
  if (!me) {
    return false;
  }
  const other = await socket(id, owner);
  try {
    return await MESSAGES[action](me, other, actingUser);
  } finally {
    me.ws.close();
    other?.ws.close();
  }
};

let failed = 0;
const lines = [];
for (const action of Object.keys(matrix)) {
  let row = "";
  for (const actor of actors) {
    row += (await cell(actor, action)) ? "Y" : "-"; // NOSONAR S9382: one cell after the other (each makes its own scene)
  }
  const good = row === matrix[action];
  if (!good) {
    failed++;
  }
  const expected = good ? "" : "  expected " + matrix[action];
  lines.push(`${good ? "PASS" : "FAIL"} ${action.padEnd(20)} ${row}${expected}`);
}
console.log(`actors: ${actors.join(", ")}`);
console.log(lines.join("\n"));
console.log(failed ? `${failed} row(s) differ` : `permission matrix: all ${Object.keys(matrix).length} × ${actors.length} cells as expected`);

// -----------------------------------------------------------------------------
// scenarios (security review of phase 4): removal, trash and the link always win
// -----------------------------------------------------------------------------

let scenarioFailures = 0;
const check = (cond, what, detail) => {
  console.log(`${cond ? "PASS" : "FAIL"} ${what}${cond || detail === undefined ? "" : " " + JSON.stringify(detail).slice(0, 300)}`);
  if (!cond) scenarioFailures++;
};
const until = async (fn, ms = 3_000) => {
  for (let waited = 0; waited < ms; waited += 50) {
    if (await fn()) return true; // NOSONAR S9382: polling in order on purpose
    await sleep(50); // NOSONAR S9382: polling in order on purpose
  }
  return false;
};
const readScene = async (id, user) => {
  const path = `/api/scenes/${id}`;
  const res = await fetch(SERVER + path, { headers: await headers("GET", path, user) }); // NOSONAR S7044: the local server under test
  return { status: res.status, body: res.ok ? await res.json() : null, version: res.headers.get("x-kurviq-version") };
};
const person = (tag, verified = true) => ({ sub: `perm-${tag}-${RUN}`, email: `${tag}${RUN}@example.com`, name: tag, avatar: null, verified });
/** a scene of a new owner with `who` added as `role` */
const sharedScene = async (who, role) => {
  const { id, owner } = await setup("owner");
  assert.equal(await request("POST", `/api/scenes/${id}/members`, owner, { body: { email: who.email, role } }), 200);
  return { id, owner };
};
const removeMember = (id, owner, who) => request("DELETE", `/api/scenes/${id}/members?email=${encodeURIComponent(who.email)}`, owner);
const move = (n, version) => ({ el: rect("r1", n, version), base: 1, fields: ["x"] });

// 1. kicked while connected
{
  const who = person("kick");
  const { id, owner } = await sharedScene(who, "write");
  const me = await socket(id, who);
  check(me?.inbox.some((m) => m.t === "init"), "kick: the member is in the room");
  await removeMember(id, owner, who);
  check(await until(() => me.closed.code === 4403), "kick: removed while connected, the socket is closed (4403)", me.closed);
}

// 2. a socket that never said hello: no answer, refused when it says it after a removal, closed after a while
{
  const who = person("nohello");
  const { id, owner } = await sharedScene(who, "write");
  const quiet = await socket(id, who, false, { hello: false });
  quiet.send({ t: "ping" });
  quiet.send({ t: "update", batch: { id: `q-${crypto.randomUUID()}`, elements: [move(77, 2)] } });
  await sleep(500);
  check(quiet.inbox.length === 0, "un-joined socket: no pong, no answer before its hello", quiet.inbox);
  await removeMember(id, owner, who);
  await sayHello(quiet);
  check(!quiet.inbox.some((m) => m.t === "init") && (await until(() => quiet.closed.code === 4403)), "un-joined socket: removed before its hello, refused at the hello (4403)", { inbox: quiet.inbox, closed: quiet.closed });
  const idle = await socket(id, owner, false, { hello: false });
  check(await until(() => idle.closed.code === 4408, 13_000), "un-joined socket: closed when no hello comes (4408)", idle.closed);
  check((await readScene(id, owner)).body?.elements.find((e) => e.id === "r1")?.x === 0, "un-joined socket: its update never landed");
}

// 3. batches in flight when the removal comes: none lands after it
{
  const who = person("inflight");
  const { id, owner } = await sharedScene(who, "write");
  const me = await socket(id, who);
  for (let i = 0; i < 40; i++) {
    me.send({ t: "update", batch: { id: `f-${i}-${crypto.randomUUID()}`, elements: [move(100 + i, 2 + i)] } });
  }
  await removeMember(id, owner, who);
  const atRemoval = (await readScene(id, owner)).version;
  await sleep(1_000);
  const later = (await readScene(id, owner)).version;
  check(atRemoval === later, "in-flight batches: nothing of the removed member lands after the removal", { atRemoval, later });
}

// 4. a trashed scene: the members' sockets close, nothing lands, no new socket; the owner's save is refused too
{
  const who = person("trash");
  const { id, owner } = await sharedScene(who, "write");
  const inRoom = await socket(id, who);
  const waiting = await socket(id, who, false, { hello: false });
  assert.equal(await request("DELETE", `/api/scenes/${id}`, owner), 200);
  check(await until(() => inRoom.closed.code !== 0), "trash: the member's open socket is closed", inRoom.closed);
  await sayHello(waiting);
  check(!waiting.inbox.some((m) => m.t === "init") && (await until(() => waiting.closed.code !== 0)), "trash: a socket opened before it can't join after it", { inbox: waiting.inbox.map((m) => m.t), closed: waiting.closed });
  check((await socket(id, who)) === null, "trash: no new socket for a member");
  const save = { json: sceneJson([rect("r1", 500)]), batch: `t-${crypto.randomUUID()}` };
  check((await request("PUT", `/api/scenes/${id}`, who, { body: save })) === 404, "trash: a member's save is refused (404)");
  check(!ok(await request("PUT", `/api/scenes/${id}`, owner, { body: save })), "trash: nothing lands while trashed, not even the owner's save");
}

// 5. a role through the link adds nobody (else they keep access once the link is off)
{
  const who = person("linkonly");
  const alt = person("alt");
  const { id, owner } = await setup("owner");
  assert.equal(await request("PATCH", `/api/scenes/${id}/sharing`, owner, { body: { linkAccess: "write" } }), 200);
  check((await request("POST", `/api/scenes/${id}/members`, who, { body: { email: who.email, role: "comment" } })) === 403, "link-write: can't add themselves");
  check((await request("POST", `/api/scenes/${id}/members`, who, { body: { email: alt.email, role: "read" } })) === 403, "link-write: can't add another account");
  await request("PATCH", `/api/scenes/${id}/sharing`, owner, { body: { linkAccess: "none" } });
  check((await readScene(id, who)).status === 404 && (await readScene(id, alt)).status === 404, "link off: no access left");
}

// 6. a commenter smuggles element and setting changes: in a save and in a live batch
{
  const who = person("smuggle");
  const { id } = await sharedScene(who, "comment");
  const before = (await readScene(id, who)).body;
  const json = JSON.stringify({ ...JSON.parse(sceneJson([rect("r1", 999)], [await commentBy(who, `c-${crypto.randomUUID().slice(0, 12)}`)])), appState: { viewBackgroundColor: "#000000" } });
  check(ok(await request("PUT", `/api/scenes/${id}`, who, { body: { json, batch: `s-${crypto.randomUUID()}` } })), "commenter save: taken (its comment)");
  const after = (await readScene(id, who)).body;
  check(after.elements.find((e) => e.id === "r1")?.x === 0 && after.appState?.viewBackgroundColor === before.appState?.viewBackgroundColor && after.kurviqComments?.length === 1, "commenter save: only the comment landed (element and background unchanged)", { x: after.elements.find((e) => e.id === "r1")?.x, bg: after.appState?.viewBackgroundColor, comments: after.kurviqComments?.length });
  const me = await socket(id, who);
  me.send({ t: "update", batch: { id: `sa-${crypto.randomUUID()}`, doc: { appState: { viewBackgroundColor: "#ff0000" }, kurviqComments: [] } } });
  me.send({ t: "update", batch: { id: `se-${crypto.randomUUID()}`, elements: [move(555, 9)] } });
  check(await until(() => me.inbox.filter((m) => m.t === "refused").length === 2), "commenter batch: settings and elements refused", me.inbox.map((m) => m.t));
  me.ws.close();
}

// 7. invitations bind only to verified addresses, and say nothing about whether an account exists
{
  const unverified = person("unverified", false);
  const { id, owner } = await setup("owner");
  await readScene(id, unverified); // the account exists, its address not verified
  const added = async (email) => {
    const path = `/api/scenes/${id}/members`;
    const res = await fetch(SERVER + path, { method: "POST", headers: { ...(await headers("POST", path, owner)), "content-type": "application/json" }, body: JSON.stringify({ email, role: "read" }) }); // NOSONAR S7044: the local server under test
    return (await res.json()).members.find((m) => m.email === email);
  };
  const known = await added(unverified.email);
  const unknown = await added(`nobody${RUN}@example.com`);
  check(JSON.stringify({ ...known, email: "" }) === JSON.stringify({ ...unknown, email: "" }), "add: the same answer for an address with or without an account", { known, unknown });
  check((await readScene(id, unverified)).status === 404, "unverified address: the invitation doesn't bind");
  const verifiedNow = { ...unverified, verified: true, name: "Verified now" };
  check((await readScene(id, verifiedNow)).status === 200, "verified at the next sign-in: it binds");
}

console.log(scenarioFailures ? `${scenarioFailures} scenario check(s) failed` : "scenarios: all good");
process.exit(failed || scenarioFailures ? 1 : 0);
