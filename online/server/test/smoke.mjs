// End-to-end smoke test of a running server (no Worker): signs requests like
// the Worker does, then creates, saves, loads, conflicts and joins a room
// with two sockets. Usage:
//   EDGE_SECRET=… SERVER=http://localhost:18080 node online/server/test/smoke.mjs
import assert from "node:assert/strict";
import WebSocket from "ws";

const SERVER = process.env.SERVER ?? "http://localhost:18080";
const SECRET = process.env.EDGE_SECRET;
const enc = new TextEncoder();
const key = await crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

const userA = { sub: `smoke-a-${Date.now()}`, email: `a${Date.now()}@example.com`, name: "Anna", avatar: null };
const userB = { sub: `smoke-b-${Date.now()}`, email: `b${Date.now()}@example.com`, name: "Ben", avatar: null };

const headers = async (method, path, user) => {
  const ts = String(Date.now());
  const u = user ? Buffer.from(JSON.stringify(user)).toString("base64url") : "";
  const ip = "127.0.0.1";
  const sig = hex(await crypto.subtle.sign("HMAC", key, enc.encode(`kurviq-edge-v1\n${ts}\n${method}\n${path}\n${u}\n${ip}`)));
  return { "x-kurviq-user": u, "x-kurviq-ts": ts, "x-kurviq-ip": ip, "x-kurviq-sig": sig };
};
const api = async (method, path, user, body) => {
  const init = { method, headers: { ...(await headers(method, path, user)), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) };
  const res = await fetch(SERVER + path, init); // NOSONAR S7044 S8476: test client of the local server under test, paths are the test's own
  const text = await res.text();
  return { status: res.status, version: res.headers.get("x-kurviq-version"), body: text ? JSON.parse(text) : null };
};
const rect = (id, x, version = 1) => ({ id, type: "rectangle", x, y: 0, width: 10, height: 10, version, versionNonce: version, index: `a${id}`, strokeColor: "#000", isDeleted: false });
const scene = (elements) => JSON.stringify({ type: "excalidraw", version: 2, elements, appState: { viewBackgroundColor: "#fff" }, files: {} });

const me = await api("GET", "/api/scenes/me", userA);
assert.equal(me.body.enabled, true);
const name = `smoke ${Date.now()}`;
const created = await api("POST", "/api/scenes", userA, { name, json: scene([rect("r1", 0)]) });
assert.equal(created.status, 201, JSON.stringify(created.body));
const id = created.body.id;
assert.equal(created.body.version, "1");
const dup = await api("POST", "/api/scenes", userA, { name });
assert.equal(dup.status, 409);

const list = await api("GET", "/api/scenes", userA);
assert.ok(list.body.scenes.some((s) => s.id === id && s.version === "1"));

let loaded = await api("GET", `/api/scenes/${id}`, userA);
assert.equal(loaded.version, "1");
assert.equal(loaded.body.elements[0].x, 0);

// a save on an old base is refused with the version the server has
const stale = await api("PUT", `/api/scenes/${id}`, userA, { json: scene([rect("r1", 5, 2)]), base: "0", batch: "s1" });
assert.equal(stale.status, 409);
assert.equal(stale.body.remoteVersion, "1");
const saved = await api("PUT", `/api/scenes/${id}`, userA, { json: scene([rect("r1", 5, 2), rect("r2", 9)]), base: "1", batch: "s2" });
assert.equal(saved.body.version, "2");
const again = await api("PUT", `/api/scenes/${id}`, userA, { json: scene([rect("r1", 5, 2), rect("r2", 9)]), base: "2", batch: "s3" });
assert.equal(again.body.changed, false);

// an old version is still there (merge base)
const old = await api("GET", `/api/scenes/${id}?version=1`, userA);
assert.equal(old.body.elements.length, 1);
assert.equal(old.body.elements[0].x, 0);
// a version that isn't one (e.g. a Drive MD5) is not answered with the current scene
assert.equal((await api("GET", `/api/scenes/${id}?version=d41d8cd98f00b204e9800998ecf8427e`, userA)).status, 404);

// others can't see it
assert.equal((await api("GET", `/api/scenes/${id}`, userB)).status, 404);

// live: two sockets of A, one sends a change, both get it applied
const open = async (user) => {
  const path = `/api/scenes/${id}/live`;
  const ws = new WebSocket(SERVER.replace("http", "ws") + path, { headers: await headers("GET", path, user) }); // NOSONAR S7044: test client of the local server under test
  const inbox = [];
  ws.on("message", (data) => inbox.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
    ws.on("unexpected-response", (_req, res) => reject(new Error(`refused ${res.statusCode}`)));
  });
  const wait = async (t) => {
    for (let i = 0; i < 100; i++) {
      const m = inbox.find((x) => x.t === t);
      if (m) {
        inbox.splice(inbox.indexOf(m), 1);
        return m;
      }
      await new Promise((r) => setTimeout(r, 30)); // NOSONAR S9382: polling for the message, in order
    }
    throw new Error(`no ${t}`);
  };
  return { ws, inbox, wait };
};
const t1 = await open(userA);
t1.ws.send(JSON.stringify({ t: "hello", v: 1 }));
const init1 = await t1.wait("init");
assert.equal(init1.seq, 2);
assert.equal(init1.elements.length, 2);
const t2 = await open(userA);
t2.ws.send(JSON.stringify({ t: "hello", v: 1, seq: 1 }));
const init2 = await t2.wait("init");
assert.equal(init2.full, false);
assert.deepEqual(init2.elements.map((e) => e.id).sort(), ["r1", "r2"]);
await t1.wait("join");

t1.ws.send(JSON.stringify({ t: "update", batch: { id: "live-1", elements: [{ el: rect("r2", 50, 2), base: 1, fields: ["x"] }] } }));
const applied = await t2.wait("applied");
assert.equal(applied.seq, 3);
assert.equal(applied.elements[0].x, 50);
await t1.wait("applied");
// the same batch again: acknowledged, not applied twice
t1.ws.send(JSON.stringify({ t: "update", batch: { id: "live-1", elements: [{ el: rect("r2", 50, 2), base: 1 }] } }));
await t1.wait("ack");
await t1.wait("ack");
t1.ws.send(JSON.stringify({ t: "pointer", x: 10, y: 20 }));
const presence = await t2.wait("presence");
assert.equal(presence.updates[0].pointer.x, 10);
// a whole-scene save while live: broadcast too
const put = await api("PUT", `/api/scenes/${id}`, userA, { json: scene([rect("r1", 7, 3), rect("r2", 50, 3)]), base: "3", batch: "s4" });
assert.equal(put.body.version, "4");
assert.equal((await t1.wait("applied")).seq, 4);

// B can't join; trash ends the room
await assert.rejects(() => open(userB));
// to the trash only at the version the caller expects
const staleTrash = await api("DELETE", `/api/scenes/${id}?base=1`, userA);
assert.equal(staleTrash.status, 409);
assert.equal(staleTrash.body.remoteVersion, "4");
const trashed = await api("DELETE", `/api/scenes/${id}?base=4`, userA);
assert.equal(trashed.status, 200);
await new Promise((r) => setTimeout(r, 200));
assert.equal(t1.ws.readyState, WebSocket.CLOSED);
const forever = await api("DELETE", `/api/scenes/${id}?forever=1`, userA);
assert.equal(forever.status, 200);
console.log("smoke: all good");
process.exit(0);
