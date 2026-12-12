// End-to-end smoke test of a running server (no Worker): signs requests like
// the Worker does, then creates, saves, loads, conflicts and joins a room
// with two sockets; the Drive import against the fake Google of `wrangler dev`
// (FAKE_GOOGLE, default http://localhost:8790/fake-google; skipped when it
// isn't running; the server needs GOOGLE_API_BASE pointing there). Usage:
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

// the account (phase 7): usage and limits, the agreement, the export (a zip), the deletion (the address typed)
await accountCases();

async function accountCases() {
  const user = { sub: `smoke-c-${Date.now()}`, email: `c${Date.now()}@example.com`, name: "Cleo", avatar: null };
  const meBefore = await api("GET", "/api/scenes/me", user);
  assert.equal(meBefore.body.consented, false);
  const info = await api("GET", "/api/account", user);
  assert.equal(info.status, 200);
  assert.equal(info.body.limits.scenes, 2000);
  assert.equal(info.body.consent, null);
  assert.equal((await api("PUT", "/api/account/consent", user, { version: "../x" })).status, 400);
  assert.equal((await api("PUT", "/api/account/consent", user, { version: "2026-01-01" })).status, 400); // only the terms in force
  const agreed = await api("PUT", "/api/account/consent", user, { version: "2026-12-11" });
  assert.equal(agreed.body.consent.version, "2026-12-11");
  assert.equal((await api("GET", "/api/scenes/me", user)).body.consented, true);
  const made = await api("POST", "/api/scenes", user, { name: `export ${Date.now()}`, json: scene([rect("e1", 0)]) });
  assert.equal(made.status, 201);
  const exportPath = "/api/account/export";
  const zip = await fetch(SERVER + exportPath, { headers: await headers("GET", exportPath, user) }); // NOSONAR S7044 S8476: test client of the local server under test
  assert.equal(zip.status, 200);
  assert.equal(zip.headers.get("content-type"), "application/zip");
  const bytes = Buffer.from(await zip.arrayBuffer());
  assert.equal(bytes.readUInt32LE(0), 0x04034b50); // a zip's first local header
  assert.equal(bytes.readUInt16LE(bytes.length - 22 + 10), 2); // the scene and account.json
  assert.equal((await api("DELETE", "/api/account", user, { email: "someone@example.com" })).status, 400);
  assert.equal((await api("POST", "/api/account", user, {})).status, 405);
  const gone = await api("DELETE", "/api/account", user, { email: user.email });
  assert.equal(gone.status, 200);
  assert.equal(gone.body.scenes, 1);
  // the deleted account is not made again by a late request (only a new sign-in makes it, online/server/src/store.ts userOf)
  assert.equal((await api("GET", `/api/scenes/${made.body.id}`, user)).status, 401);
  assert.equal((await api("GET", "/api/account", user)).status, 401);
  console.log("smoke: account cases good");
}

// the Drive backup's setting (phase 5): off at first; on only with the Worker's grant for this user (the
// refresh token, encrypted with a key derived from EDGE_SECRET and bound to the user and the time); off again.
// The writes to Drive are the jobs' (scenes-plugin/test/e2e/cloud-backup.mjs).
await backupCases();

async function backupCases() {
  const path = "/api/drive/backup";
  const first = await api("GET", path, userA);
  assert.equal(first.status, 200);
  assert.equal(first.body.backup, "off");
  if (!first.body.available) {
    console.log("smoke: the backup cases need DRIVE_TOKEN_KEY on the server (skipped)");
    return;
  }
  /** the Worker's header (online/server/src/driveGrant.ts), sealed here the same way */
  const grant = async (sub, token, now = Date.now()) => {
    const purpose = "kurviq-drive-grant-v1";
    const base = await crypto.subtle.importKey("raw", enc.encode(SECRET), "HKDF", false, ["deriveKey"]);
    const aes = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode(purpose), info: enc.encode("aes-gcm") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`${purpose}\n${sub}\n${now}`) }, aes, enc.encode(token));
    return `${now}.${Buffer.from(iv).toString("base64url")}.${Buffer.from(data).toString("base64url")}`;
  };
  const put = async (value) => {
    const res = await fetch(SERVER + path, { method: "PUT", headers: { ...(await headers("PUT", path, userA)), ...(value ? { "x-kurviq-drive-grant": value } : {}) } }); // NOSONAR S7044: test client of the local server under test
    return { status: res.status, body: await res.json() };
  };
  assert.equal((await put(null)).status, 400);
  assert.equal((await put(await grant(userB.sub, "1//smoke"))).status, 400, "another user's grant");
  assert.equal((await put(await grant(userA.sub, "1//smoke", Date.now() - 300_000))).status, 400, "an old grant");
  const on = await put(await grant(userA.sub, "1//smoke"));
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.backup, "on");
  assert.equal(on.body.error, null);
  assert.equal((await api("GET", path, userB)).body.backup, "off");
  const off = await api("DELETE", path, userA);
  assert.equal(off.body.backup, "off");
  console.log("smoke: backup cases good");
}

// the Drive import (phase 2): the browser sends each Drive file with the user's Google token; the server asks
// Google (the fake one of `wrangler dev`, GOOGLE_API_BASE of the server) who owns it and what its md5 is
const FAKE = process.env.FAKE_GOOGLE ?? "http://localhost:8790/fake-google";
const fakeUp = await fetch(`${FAKE}/admin`).then((r) => r.ok, () => false);
if (fakeUp) {
  await importCases();
} else {
  console.log(`smoke: the import cases need the fake Google at ${FAKE} (skipped)`);
}

async function importCases() {
  const fakeAdmin = (path, body) => fetch(`${FAKE}/admin/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
  /** a Google access token of the fake for the user (its OAuth code flow) */
  const tokenOf = async (user) => {
    const redirect = "http://localhost/smoke";
    const params = new URLSearchParams({ client_id: "smoke", redirect_uri: redirect, response_type: "code", scope: "openid email https://www.googleapis.com/auth/drive.file", state: "s", email: user.email });
    const approved = await fetch(`${FAKE}/oauth/approve?${params}`, { redirect: "manual" });
    const code = new URL(approved.headers.get("location")).searchParams.get("code");
    const form = new URLSearchParams({ grant_type: "authorization_code", code, client_id: "smoke", client_secret: "fake-secret", redirect_uri: redirect });
    return (await (await fetch(`${FAKE}/oauth/token`, { method: "POST", body: form })).json()).access_token;
  };
  /** a scene file in the user's Drive that Kurviq may open (fileId: a new version of that file) */
  const driveWrite = async (user, name, content, fileId) => {
    const file = await fakeAdmin("write", { email: user.email, name: `${name}.excalidraw`, mimeType: "application/vnd.excalidraw+json", content, ...(fileId ? { fileId } : {}) });
    await fakeAdmin("grant", { email: user.email, fileId: file.id });
    return file;
  };
  const [tokenA, tokenB] = [await tokenOf(userA), await tokenOf(userB)];
  const importAs = async (user, token, body) => {
    const path = "/api/scenes/import";
    const res = await fetch(SERVER + path, { method: "POST", headers: { ...(await headers("POST", path, user)), "content-type": "application/json", ...(token ? { "x-google-token": token } : {}) }, body: JSON.stringify(body) }); // NOSONAR S7044: test client of the local server under test
    return { status: res.status, body: await res.json() };
  };

  const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const comment = { id: "comment1", thread: "comment1", text: "imported comment", at: Date.now(), u: Date.now(), by: { name: "Anna", key: "0123456789abcdef" }, pin: { x: 1, y: 2 } };
  const driveFile = (elements, extra = {}) => JSON.stringify({ type: "excalidraw", version: 2, elements, appState: { viewBackgroundColor: "#fff", kurviqPresentation: true }, files: {}, ...extra });
  const imageEl = { ...rect("img1", 100), type: "image", fileId: "imgfile1", status: "saved", scale: [1, 1] };
  const first = driveFile([rect("d1", 0), rect("d2", 20), imageEl], { kurviqComments: [comment], files: { imgfile1: { id: "imgfile1", mimeType: "image/png", dataURL: PNG, created: 1 } } });
  const plan = await driveWrite(userA, "Imported plan", first);
  const imp = (user, token, body = {}) => importAs(user, token, { driveFileId: plan.id, name: "Imported plan", md5: plan.md5Checksum, json: first, ...body });

  // no token, or content that isn't Google's current one: refused
  assert.equal((await imp(userA, null)).status, 401);
  const stale = await imp(userA, tokenA, { md5: "0".repeat(32) });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.changed, true);

  const imported = await imp(userA, tokenA);
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  assert.equal(imported.body.status, "imported");
  const importedId = imported.body.id;
  let content = await api("GET", `/api/scenes/${importedId}`, userA);
  assert.equal(content.body.elements.length, 3);
  assert.equal(content.body.kurviqComments.length, 1);
  assert.equal(content.body.appState.kurviqPresentation, true);
  assert.ok(content.body.files.imgfile1?.dataURL.startsWith("data:image/png"));
  // the same file again: nothing happens
  const same = await imp(userA, tokenA);
  assert.equal(same.body.status, "unchanged");
  assert.equal(same.body.id, importedId);

  // B can't read A's file in Drive: refused; once shared with B, only a copy, whatever B claims
  assert.equal((await imp(userB, tokenB)).status, 403);
  await fakeAdmin("share", { fileId: plan.id, email: userB.email, role: "writer" });
  await fakeAdmin("grant", { email: userB.email, fileId: plan.id });
  const notOwner = await imp(userB, tokenB, { ownerEmail: userB.email });
  assert.equal(notOwner.status, 409);
  assert.equal(notOwner.body.notOwner, true);
  assert.equal(notOwner.body.owner, userA.email.toLowerCase());
  const copied = await imp(userB, tokenB, { copy: true });
  assert.equal(copied.body.status, "copied");
  assert.notEqual(copied.body.id, importedId);
  assert.equal((await api("GET", `/api/scenes/${copied.body.id}`, userB)).body.elements.length, 3);

  // a name the user has already: a free one
  const second = driveFile([rect("e1", 0)]);
  const plan2 = await driveWrite(userA, "Imported plan", second);
  const clash = await importAs(userA, tokenA, { driveFileId: plan2.id, name: "Imported plan.excalidraw", md5: plan2.md5Checksum, json: second });
  assert.equal(clash.body.status, "imported");
  assert.equal(clash.body.name, "Imported plan (2)");

  // changed in the cloud (d1's colour) and in Drive (d1 moved, d2 removed, d3 new): merged per element
  const cloudEdit = structuredClone(content.body);
  cloudEdit.elements = cloudEdit.elements.map((el) => (el.id === "d1" ? { ...el, strokeColor: "#f00", version: el.version + 1 } : el));
  const edited = await api("PUT", `/api/scenes/${importedId}`, userA, { json: JSON.stringify(cloudEdit), base: content.version, batch: `edit-${Date.now()}` });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const later = driveFile([{ ...rect("d1", 0), x: 50, version: 2, versionNonce: 99 }, rect("d3", 40), imageEl], { kurviqComments: [comment, { ...comment, id: "comment2", thread: "comment2", text: "later" }] });
  const changed = await driveWrite(userA, "Imported plan", later, plan.id);
  const merged = await imp(userA, tokenA, { md5: changed.md5Checksum, json: later });
  assert.equal(merged.body.status, "merged", JSON.stringify(merged.body));
  content = await api("GET", `/api/scenes/${importedId}`, userA);
  const byId = Object.fromEntries(content.body.elements.map((el) => [el.id, el]));
  assert.equal(byId.d1.x, 50);
  assert.equal(byId.d1.strokeColor, "#f00");
  assert.equal(byId.d2, undefined);
  assert.ok(byId.d3);
  assert.equal(content.body.kurviqComments.length, 2);
  // the version before the merge is kept (History)
  assert.equal((await api("GET", `/api/scenes/${importedId}?version=${edited.body.version}`, userA)).body.elements.length, 3);
  // after the scene was deleted for good: imported anew
  assert.equal((await api("DELETE", `/api/scenes/${importedId}?forever=1`, userA)).status, 200);
  const anew = await imp(userA, tokenA, { md5: changed.md5Checksum, json: later });
  assert.equal(anew.body.status, "imported");
  assert.notEqual(anew.body.id, importedId);
  // the report
  const report = await api("GET", "/api/scenes/imports", userA);
  assert.deepEqual(report.body.imports.slice(0, 5).map((row) => row.detail), ["imported", "merged", "imported", "unchanged", "imported"]);
  assert.ok(report.body.files.some((file) => file.driveFileId === plan.id && file.md5 === changed.md5Checksum));
  assert.equal((await api("GET", "/api/scenes/imports", userB)).body.imports[1].detail, "notOwner");
  console.log("smoke: import cases good");
}

console.log("smoke: all good");
process.exit(0);
