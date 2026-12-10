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

const OWNER = { sub: `perm-o-${RUN}`, email: `owner${RUN}@example.com`, name: "Owner", avatar: null };
const ME = { sub: `perm-m-${RUN}`, email: `me${RUN}@example.com`, name: "Me", avatar: null };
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
  const name = `perm ${actor} ${crypto.randomUUID().slice(0, 8)}`;
  const id = await (async () => {
    const path = "/api/scenes";
    const res = await fetch(SERVER + path, { method: "POST", headers: { ...(await headers("POST", path, OWNER)), "content-type": "application/json" }, body: JSON.stringify({ name, json: sceneJson([rect("r1", 0)]) }) }); // NOSONAR S7044: the local server under test
    return (await res.json()).id;
  })();
  assert.ok(id, `scene for ${actor}`);
  assert.equal(await request("PUT", `/api/scenes/${id}/files/img-1`, OWNER, { raw: PNG, type: "image/png" }), 200);
  assert.equal(await request("POST", `/api/scenes/${id}/members`, OWNER, { body: { email: THIRD, role: "read" } }), 200);
  const member = (role) => request("POST", `/api/scenes/${id}/members`, OWNER, { body: { email: ME.email, role } });
  const link = (linkAccess) => request("PATCH", `/api/scenes/${id}/sharing`, OWNER, { body: { linkAccess } });
  let user = ME;
  let expired = false;
  switch (actor) {
    case "owner":
      user = OWNER;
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
      assert.equal(await request("DELETE", `/api/scenes/${id}/members?email=${encodeURIComponent(ME.email)}`, OWNER), 200);
      break;
    case "members-off":
      await member("write");
      assert.equal(await request("PATCH", `/api/scenes/${id}/sharing`, OWNER, { body: { membersEnabled: false } }), 200);
      break;
    case "expired":
      await member("write");
      expired = true;
      break;
    default:
      break;
  }
  return { id, user, expired, actingUser: user ?? ME };
};

/** the HTTP actions: the request each makes */
const HTTP = {
  "scene.read": (id) => as("GET", `/api/scenes/${id}`),
  "scene.readVersion": (id) => as("GET", `/api/scenes/${id}?version=1`),
  "scene.save": async (id, who) => as("PUT", `/api/scenes/${id}`, null, { json: sceneJson([rect("r1", 0)], [await commentBy(who, `c-${crypto.randomUUID().slice(0, 12)}`)]), batch: `b-${crypto.randomUUID()}` }),
  "scene.rename": (id) => as("PATCH", `/api/scenes/${id}`, null, { name: `renamed ${crypto.randomUUID().slice(0, 8)}` }),
  "scene.linkAccess": (id) => as("PATCH", `/api/scenes/${id}`, null, { linkAccess: "comment" }),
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
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** a socket into the scene's room (null: refused), with what it receives */
const socket = async (id, user, expired = false) => {
  const path = `/api/scenes/${id}/live`;
  const ws = new WebSocket(SERVER.replace("http", "ws") + path, { headers: await headers("GET", path, user, expired) }); // NOSONAR S7044: the local server under test
  const inbox = [];
  ws.on("message", (data) => inbox.push(JSON.parse(data.toString())));
  const opened = await new Promise((resolve) => {
    ws.on("open", () => resolve(true));
    ws.on("error", () => resolve(false));
    ws.on("unexpected-response", () => resolve(false));
  });
  if (!opened) {
    return null;
  }
  ws.send(JSON.stringify({ t: "hello", v: 1 }));
  for (let i = 0; i < 50 && !inbox.some((m) => m.t === "init"); i++) {
    await sleep(20); // NOSONAR S9382: waiting for the room's init
  }
  return { ws, inbox, send: (message) => ws.send(JSON.stringify(message)) };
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
  const { id, user, expired, actingUser } = await setup(actor);
  if (HTTP[action]) {
    const call = await HTTP[action](id, actingUser);
    return ok(await request(call.method, call.path, user, { body: call.body, raw: call.raw, type: call.type, expired }));
  }
  const me = await socket(id, user, expired);
  if (!me) {
    return false;
  }
  const other = await socket(id, OWNER);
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
  lines.push(`${good ? "PASS" : "FAIL"} ${action.padEnd(20)} ${row}${good ? "" : `  expected ${matrix[action]}`}`);
}
console.log(`actors: ${actors.join(", ")}`);
console.log(lines.join("\n"));
console.log(failed ? `${failed} row(s) differ` : `permission matrix: all ${Object.keys(matrix).length} × ${actors.length} cells as expected`);
process.exit(failed ? 1 : 0);
