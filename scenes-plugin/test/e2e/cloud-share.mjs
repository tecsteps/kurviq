// Cloud scenes e2e (phase 4, sharing and comments): an owner shares a cloud scene with three
// people (Can edit, Can comment, Can view) in the share dialog at /<name>/share, and with anyone
// with the link (view). Each opens it at /s/<id>/<name> in their own browser: the editor draws
// (the owner sees it live), the commenter's canvas is read only and its comment reaches the room
// (an element change of it is refused), the viewer sees it read only; a signed-out guest gets the
// public snapshot in the viewer, without a socket. Then: a role change reaches the open tab, a
// removal and the switch "People added have access" end the open sessions, "Shared with me" and
// unread threads are listed. The dialog follows the URL (reload, back, forward).
// Real Worker (CLOUD_SCENES on, CLOUD_ORIGIN = a local server) + fake Google: KURVIQ_URL
// (default http://localhost:8790), CHROME.
// Usage: node cloud-share.mjs
import { createRequire } from "node:module";
const puppeteer = createRequire(import.meta.url)(new URL("../../../excalidraw/node_modules/puppeteer-core/cjs-entry-core.js", import.meta.url).pathname);

const BASE = process.env.KURVIQ_URL || "http://localhost:8790";
const RUN = Date.now() % 100000;
const OWNER = `owner${RUN}@example.test`;
const WRITER = `writer${RUN}@example.test`;
const COMMENTER = `commenter${RUN}@example.test`;
const READER = `reader${RUN}@example.test`;
const NAME = `Shared ${RUN}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (cond, what, extra) => {
  const detail = extra === undefined ? "" : " " + JSON.stringify(extra).slice(0, 400);
  console.log(`${cond ? "PASS" : "FAIL"} ${what}${detail}`);
  if (!cond) failed++;
};
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME || "/Users/fabianwesner/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  headless: "new",
  defaultViewport: { width: 1300, height: 850 },
});
const errors = [];
const watch = (page, tag) => {
  page.on("pageerror", (e) => errors.push(`${tag} PAGEERROR: ${e.message.slice(0, 200)}`));
  page.on("dialog", (d) => d.accept().catch(() => {}));
};

/** polls `check` in the page until it is true (false after ~`tries` × 100 ms) */
const until = async (page, check, arg, tries = 300) => {
  for (let i = 0; i < tries; i++) {
    if (await page.evaluate(check, arg).catch(() => false)) return true; // NOSONAR S9382: polling in order on purpose
    await sleep(100); // NOSONAR S9382: polling in order on purpose
  }
  return false;
};
const ready = (page, space) =>
  until(page, (space) => !!window.__scenes?.getApi() && !window.__scenes.getState().busy && (localStorage.getItem("kurviq-space") ?? localStorage.getItem("kurviq-own-space")) === space, space);
const live = (page) => until(page, () => window.__cloudLive?.getView().status === "live");
const ids = (page) => page.evaluate(() => window.__scenes.getApi().getSceneElements().map((e) => e.id).sort((a, b) => a.localeCompare(b)));
const api = (page, method, path, body) =>
  page.evaluate(
    async ({ method, path, body }) => {
      const res = await fetch(path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    { method, path, body },
  );

const signIn = async (page, email) => {
  await page.goto(`${BASE}/auth/login?return=${encodeURIComponent("/")}`, { waitUntil: "domcontentloaded" });
  for (let i = 0; i < 3 && page.url().includes("/fake-google/oauth/authorize"); i++) {
    await page.goto(page.url().replace("/authorize", "/approve") + `&email=${encodeURIComponent(email)}`, { waitUntil: "domcontentloaded" }); // NOSONAR S9382: in order on purpose
    await sleep(500); // NOSONAR S9382: in order on purpose
  }
  // an account moves into Kurviq cloud only once it agreed to the cloud's privacy terms (the launch banner, D50): agreed here directly
  await page.evaluate(() => fetch("/api/account/consent", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "2026-12-10" }) })).catch(() => {});
  await page.reload({ waitUntil: "domcontentloaded" });
  // the app's cloud check after the reload moves the tab into the account's cloud space (and may load the page once
  // more): a link opened before that is overtaken by the move, so wait until the tab has settled there
  if (!(await ready(page, `c:${email}`))) {
    throw new Error(`${email}: the tab never settled in its cloud space after signing in`);
  }
};

const rect = (id, x, y = 100) => ({
  id, type: "rectangle", x, y, width: 60, height: 40, angle: 0,
  strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
  roughness: 1, opacity: 100, groupIds: [], frameId: null, index: null, roundness: null, seed: 1, version: 1,
  versionNonce: crypto.getRandomValues(new Uint32Array(1))[0] >>> 1, isDeleted: false, boundElements: null, updated: Date.now(), link: null, locked: false,
});
const draw = (page, elements) =>
  page.evaluate((elements) => {
    const api = window.__scenes.getApi();
    api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), ...elements], captureUpdate: "IMMEDIATELY" });
  }, elements);

/** a person in a browser of their own (a context), signed in */
const person = async (tag, email) => {
  const ctx = await browser.createIncognitoBrowserContext();
  const page = await ctx.newPage();
  watch(page, tag);
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await signIn(page, email);
  return page;
};

// 1. the owner: a cloud scene with a rectangle
const O = await person("owner", OWNER);
ok(await ready(O, `c:${OWNER}`), "owner: in the cloud space");
await O.evaluate((name) => window.__scenes.create(name), NAME);
await draw(O, [rect("sharerect1", 100)]);
let sceneId = null;
for (let i = 0; i < 60 && !sceneId; i++) {
  await O.evaluate(() => window.__scenes.syncNow?.({ refresh: true })).catch(() => {}); // NOSONAR S9382: polling in order on purpose
  await sleep(500); // NOSONAR S9382: polling in order on purpose
  sceneId = ((await api(O, "GET", "/api/scenes")).body?.scenes ?? []).find((s) => s.name === NAME)?.id ?? null; // NOSONAR S9382: polling in order on purpose
}
ok(!!sceneId, "owner: the scene is on the server", sceneId);
ok(await live(O), "owner: live in the scene's room");

// 2. the share dialog has its own URL; people are added in it
await O.goto(`${BASE}/${encodeURIComponent(NAME)}/share`, { waitUntil: "domcontentloaded" });
ok(await ready(O, `c:${OWNER}`), "owner: reloaded at /<name>/share");
ok(await until(O, () => !!document.querySelector(".kq-cloud-share .kq-share__people")), "the share dialog opens from the URL");
await O.type(".kq-share__add input[name=email]", WRITER);
await O.select(".kq-share__add select[name=role]", "write");
await O.click(".kq-share__add button[type=submit]");
ok(await until(O, (email) => document.querySelector(".kq-cloud-share")?.innerText.includes(email), WRITER), "owner: the editor is listed", await O.evaluate(() => document.querySelector(".kq-cloud-share")?.innerText.slice(0, 300)));
ok(await O.evaluate(() => document.querySelector(".kq-cloud-share")?.innerText.includes("invited, not signed in yet")), "…as invited (no account yet)");
for (const [email, role] of [[COMMENTER, "comment"], [READER, "read"]]) {
  const added = await api(O, "POST", `/api/scenes/${sceneId}/members`, { email, role }); // NOSONAR S9382: in order on purpose
  ok(added.status === 200, `owner: ${role} added`, added);
}
await O.select(".kq-cloud-share select[name=linkAccess]", "read");
ok(await until(O, async (id) => (await (await fetch(`/api/scenes/${id}/members`)).json()).linkAccess === "read", sceneId), "owner: anyone with the link can view");
// the dialog has taken the change (its layout settles: the close button stays where it is)
ok(await until(O, () => { const select = document.querySelector(".kq-cloud-share select[name=linkAccess]"); return select?.value === "read" && !select.disabled; }), "the dialog shows the new general access");
await sleep(300);
await O.click(".kq-cloud-share .kq-close");
ok(await until(O, (name) => location.pathname === `/${encodeURIComponent(name)}` && !document.querySelector(".kq-cloud-share"), NAME), "closed: the URL drops /share", await O.evaluate(() => [location.pathname, !!document.querySelector(".kq-cloud-share"), document.querySelector(".kq-cloud-share")?.innerText.slice(-200)]));
await O.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});
ok(await until(O, () => location.pathname.endsWith("/share") && !!document.querySelector(".kq-cloud-share")), "back: the dialog is open again", await O.evaluate(() => location.pathname));
await O.goForward({ waitUntil: "domcontentloaded" }).catch(() => {});
ok(await until(O, () => !location.pathname.endsWith("/share") && !document.querySelector(".kq-cloud-share")), "forward: closed again");
ok(await live(O), "owner: still live");
const link = `${BASE}/s/${sceneId}/${encodeURIComponent(NAME)}`;

// 3. the editor opens the link: its own space for the scene, live, draws; the owner sees it
const W = await person("writer", WRITER);
const shared = (await api(W, "GET", "/api/scenes")).body?.scenes?.find((s) => s.id === sceneId);
ok(shared?.role === "write" && shared?.shared === true, "editor: Shared with me (the invite was bound at sign-in)", shared);
await W.goto(link, { waitUntil: "domcontentloaded" });
ok(await ready(W, `k:${sceneId}`), "editor: the scene's own space", await W.evaluate(() => [localStorage.getItem("kurviq-space"), location.pathname]));
ok(await live(W), "editor: live");
ok(await until(W, () => window.__scenes.getApi().getSceneElements().some((e) => e.id === "sharerect1")), "editor: sees the owner's rectangle");
ok(await W.evaluate((id) => location.pathname.startsWith(`/s/${id}/`), sceneId), "editor: the URL stays /s/<id>/<name>", await W.evaluate(() => location.pathname));
await draw(W, [rect("sharerectW", 300)]);
ok(await until(O, () => window.__scenes.getApi().getSceneElements().some((e) => e.id === "sharerectW")), "owner: sees the editor's rectangle live");
ok(await W.evaluate(() => !window.__scenes.getApi().getAppState().viewModeEnabled), "editor: can draw (not view mode)");

// 4. the commenter: read only canvas; a comment reaches the room, an element change is refused
const C = await person("commenter", COMMENTER);
await C.goto(link, { waitUntil: "domcontentloaded" });
ok(await ready(C, `k:${sceneId}`), "commenter: the scene's own space");
ok(await live(C), "commenter: live");
ok(await until(C, () => window.__cloudLive.getView().readOnly !== null && window.__scenes.getApi().getAppState().viewModeEnabled), "commenter: the canvas is read only", await C.evaluate(() => window.__cloudLive.getView()));
const commentSent = await C.evaluate(async (email) => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`kurviq-comment:${email}`)));
  const key = Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
  const now = Date.now();
  const comment = { id: `cthread${now}`, thread: `cthread${now}`, by: { key, name: "Commenter" }, at: now, u: now, text: "Looks good", pin: { x: 120, y: 120 } };
  return window.__cloudLive.session.send({ t: "update", batch: { id: `cb-${now}`, doc: { kurviqComments: [comment] } } });
}, COMMENTER);
ok(commentSent, "commenter: sends a comment through the room");
let comments = [];
for (let i = 0; i < 40 && !comments.some((c) => c.text === "Looks good"); i++) {
  await sleep(250); // NOSONAR S9382: polling in order on purpose
  comments = (await api(O, "GET", `/api/scenes/${sceneId}`)).body?.kurviqComments ?? []; // NOSONAR S9382: polling in order on purpose
}
ok(comments.some((c) => c.text === "Looks good"), "the comment is stored", comments.map((c) => c.text));
const refused = await C.evaluate(async () => {
  const seen = [];
  const ws = window.__cloudLive.session?.ws ?? null;
  const listener = (event) => seen.push(JSON.parse(event.data));
  ws?.addEventListener("message", listener);
  window.__cloudLive.session.send({ t: "update", batch: { id: `cx-${Date.now()}`, elements: [{ el: { id: "sharerect1", type: "rectangle", x: 999, y: 0, version: 99, versionNonce: 9 }, base: 1, fields: ["x"] }] } });
  for (let i = 0; i < 30 && !seen.some((m) => m.t === "refused" || m.t === "ack"); i++) await new Promise((r) => setTimeout(r, 100)); // NOSONAR S9382: polling for the answer, in order on purpose
  ws?.removeEventListener("message", listener);
  return seen.find((m) => m.t === "refused" || m.t === "ack") ?? null;
});
ok(refused?.t === "refused", "commenter: an element change is refused by the room", refused);
const unread = (await api(W, "GET", "/api/scenes/unread")).body?.scenes?.[sceneId];
ok(unread === 1, "editor: one unread thread in Shared with me", unread);

// 4b. comments in the UI: every change reaches the room by itself (QA 2026-12-11: a reply went only with
// a mouse move, a resolve only with the next drawing, a commenter's thread only when someone joined)
const storedComments = async () => (await api(O, "GET", `/api/scenes/${sceneId}`)).body?.kurviqComments ?? [];
const stored = async (check, seconds = 3) => {
  for (let i = 0; i < seconds * 4; i++) {
    if (check(await storedComments())) return true; // NOSONAR S9382: polling in order on purpose
    await sleep(250); // NOSONAR S9382: polling in order on purpose
  }
  return false;
};
const threadId = comments.find((c) => c.text === "Looks good")?.thread;
const unreadPins = (page) => page.evaluate(() => [...document.querySelectorAll(".kq-cm-pin")].filter((pin) => /\(unread\)/.test(pin.getAttribute("aria-label") ?? "")).length);
// a thread unread on the editor's first device is unread on a second device too (QA: read there)
const W2 = await person("editor-2", WRITER);
await W2.goto(link, { waitUntil: "domcontentloaded" });
ok(await ready(W2, `k:${sceneId}`) && (await live(W2)), "editor's second device: live");
ok(await until(W, () => document.querySelectorAll(".kq-cm-pin").length === 1), "editor: the commenter's pin");
ok((await unreadPins(W)) === 1, "editor: the thread is unread");
ok(await until(W2, () => [...document.querySelectorAll(".kq-cm-pin")].some((pin) => /\(unread\)/.test(pin.getAttribute("aria-label") ?? ""))), "editor's second device: unread too (the account's reads)", await W2.evaluate(() => [...document.querySelectorAll(".kq-cm-pin")].map((p) => p.getAttribute("aria-label"))));
await W2.close();
// the owner opens it by its pin: the thread has its URL (reload keeps it open, Esc closes, Back opens it again)
await (await O.$(".kq-cm-pin")).click();
ok(await until(O, (id) => location.hash === `#comment=${id}` && !!document.querySelector(".kq-cm-popover"), threadId), "owner: a thread opened by its pin has its URL", await O.evaluate(() => location.href));
await O.reload({ waitUntil: "domcontentloaded" });
ok(await ready(O, `c:${OWNER}`) && (await live(O)), "owner: reloaded");
ok(await until(O, (id) => location.hash === `#comment=${id}` && !!document.querySelector(".kq-cm-popover .kq-cm-reply textarea"), threadId), "owner: the thread is open again after the reload");
// a reply, then nothing (no mouse move, no drawing): stored within the batching delay
await O.type(".kq-cm-popover .kq-cm-reply textarea", "Thanks");
await O.click(".kq-cm-popover .kq-cm-reply .kq-cm-send");
ok(await stored((list) => list.some((c) => c.text === "Thanks")), "owner: a reply reaches the room by itself");
await O.click('.kq-cm-popover button[aria-label="Resolve"]');
ok(await stored((list) => list.some((c) => c.id === threadId && c.done)), "owner: resolving reaches the room by itself");
await O.click('.kq-cm-popover button[aria-label="Reopen"]');
ok(await stored((list) => list.some((c) => c.id === threadId && !c.done)), "owner: reopening reaches the room by itself");
await O.keyboard.press("Escape");
ok(await until(O, () => location.hash === "" && !document.querySelector(".kq-cm-popover")), "owner: closed, the URL drops the thread", await O.evaluate(() => location.href));
await O.goBack();
ok(await until(O, (id) => location.hash === `#comment=${id}` && !!document.querySelector(".kq-cm-popover"), threadId), "owner: back opens the thread again");
await O.goForward();
ok(await until(O, () => location.hash === "" && !document.querySelector(".kq-cm-popover")), "owner: forward closes it");
// the commenter's own new thread (Shift+C), with nobody joining afterwards
await C.mouse.click(700, 500);
await C.keyboard.down("Shift");
await C.keyboard.press("C");
await C.keyboard.up("Shift");
await sleep(300);
await C.mouse.click(1000, 300);
ok(await until(C, () => !!document.querySelector(".kq-cm-popover textarea"), undefined, 30), "commenter: Shift+C opens a new comment");
await C.type(".kq-cm-popover textarea", "Second note");
await C.click(".kq-cm-popover .kq-cm-send");
ok(await stored((list) => list.some((c) => c.text === "Second note")), "commenter: a new thread reaches the room by itself");
await C.keyboard.press("Escape");

// 5. the viewer: read only, live (cursors), and the agent of its tab can't edit
const R = await person("reader", READER);
await R.goto(link, { waitUntil: "domcontentloaded" });
ok(await ready(R, `k:${sceneId}`), "viewer: the scene's own space");
ok(await live(R), "viewer: live");
ok(await until(R, () => window.__scenes.getApi().getAppState().viewModeEnabled && window.__scenes.getApi().getSceneElements().some((e) => e.id === "sharerectW")), "viewer: read only, sees everything");
const agent = await R.evaluate(async (name) => {
  try {
    const result = await window.__agentCommand?.({ type: "edit", scene: name, add: [{ type: "rectangle", id: "agentrect", x: 0, y: 0, width: 10, height: 10 }] });
    return { ok: true, result: JSON.stringify(result).slice(0, 200) };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}, NAME);
ok(JSON.stringify(agent).includes("read-only access"), "viewer: an agent's edit is refused", agent);
// read → write switches the open tab to the full editor, and back (QA: it stayed in view mode until a reload)
await R.evaluate(() => (window.__noReload = true));
await api(O, "POST", `/api/scenes/${sceneId}/members`, { email: READER, role: "write" });
ok(await until(R, () => window.__cloudLive.getView().readOnly === null && !window.__scenes.getApi().getAppState().viewModeEnabled && !document.querySelector(".kq-readonly")), "viewer made an editor: the full editor, live", await R.evaluate(() => ({ view: window.__cloudLive.getView(), viewMode: window.__scenes.getApi().getAppState().viewModeEnabled, bar: document.querySelector(".kq-readonly")?.textContent })));
await api(O, "POST", `/api/scenes/${sceneId}/members`, { email: READER, role: "read" });
ok(await until(R, () => window.__cloudLive.getView().readOnly !== null && window.__scenes.getApi().getAppState().viewModeEnabled), "…and a viewer again: view mode, live");
ok(await R.evaluate(() => window.__noReload === true), "…without a reload");

// 6. a signed-out guest: the public snapshot in the viewer, no socket
const guestCtx = await browser.createIncognitoBrowserContext();
const G = await guestCtx.newPage();
watch(G, "guest");
const guestRequests = [];
G.on("request", (request) => guestRequests.push(request.url()));
await G.goto(link, { waitUntil: "domcontentloaded" });
ok(
  await until(G, () => window.__publicViewer?.getSceneElements().some((e) => e.id === "sharerect1")),
  "guest: the viewer shows the scene (as of its last snapshot)",
  await G.evaluate(() => window.__publicViewer?.getSceneElements().map((e) => e.id) ?? null).catch(() => null),
);
ok(guestRequests.some((url) => url.includes(`/api/scenes/${sceneId}/public`)), "guest: read from the public snapshot");
ok(!guestRequests.some((url) => url.includes("/live")), "guest: no socket");
const snapshot = await fetch(`${BASE}/api/scenes/${sceneId}/public`); // NOSONAR S7044: the local Worker under test
ok(snapshot.ok && /max-age=60/.test(snapshot.headers.get("cache-control") ?? ""), "the snapshot is cached for 60 s", snapshot.headers.get("cache-control"));

// 7. a role change reaches the open tab; a removal ends the session
const promoted = await api(O, "POST", `/api/scenes/${sceneId}/members`, { email: COMMENTER, role: "write" });
ok(promoted.status === 200, "owner: the commenter may edit now", promoted);
ok(await until(C, () => window.__cloudLive.getView().readOnly === null && !window.__scenes.getApi().getAppState().viewModeEnabled), "commenter: the open tab can draw now", await C.evaluate(() => window.__cloudLive.getView()));
// removed while anyone with the link can view: still a viewer (through the link), the session stays
const removed = await api(O, "DELETE", `/api/scenes/${sceneId}/members?email=${encodeURIComponent(READER)}`);
ok(removed.status === 200, "owner: the viewer is removed", removed);
await sleep(1500);
ok(await R.evaluate(() => window.__cloudLive.getView().status === "live"), "viewer: still in through the link", await R.evaluate(() => window.__cloudLive.getView()));
// the link off: no access left, the open session ends
await api(O, "PATCH", `/api/scenes/${sceneId}/sharing`, { linkAccess: "none" });
ok(await until(R, () => window.__cloudLive.getView().status !== "live"), "link off: the removed viewer's session ends", await R.evaluate(() => window.__cloudLive.getView()));
ok(await until(R, () => /no longer have access/.test(window.__cloudLive.getView().notice ?? "")), "viewer: told why", await R.evaluate(() => window.__cloudLive.getView().notice));
ok((await api(R, "GET", `/api/scenes/${sceneId}`)).status === 404, "viewer: can't read it any more");
ok(await C.evaluate(() => window.__cloudLive.getView().status === "live"), "the people still added stay in");

// 8. the switch "People added have access" off: the editor's session ends, the list drops it
const off = await api(O, "PATCH", `/api/scenes/${sceneId}/sharing`, { membersEnabled: false });
ok(off.status === 200, "owner: people added switched off", off);
ok(await until(W, () => window.__cloudLive.getView().status !== "live"), "editor: the session ends");
// nothing stays editable (QA: the scene stayed in the full editor and took new drawings)
ok(await until(W, () => window.__scenes.getApi().getAppState().viewModeEnabled && /no longer have access/.test(document.querySelector(".kq-readonly")?.textContent ?? "")), "editor: the scene stays read only, and says why", await W.evaluate(() => ({ viewMode: window.__scenes.getApi().getAppState().viewModeEnabled, bar: document.querySelector(".kq-readonly")?.textContent ?? null })));
const drawnBefore = (await ids(W)).length;
await W.mouse.click(700, 500);
await W.keyboard.press("r");
await W.mouse.move(400, 500);
await W.mouse.down();
await W.mouse.move(480, 580, { steps: 5 });
await W.mouse.up();
await sleep(500);
ok((await ids(W)).length === drawnBefore, "editor: drawing adds nothing");
ok(await W.evaluate(() => !window.__scenes.canComment()), "editor: no comments either");
ok(!((await api(W, "GET", "/api/scenes")).body?.scenes ?? []).some((s) => s.id === sceneId), "editor: no longer in Shared with me");
// the Worker's cached copy (60 s, the same for every query string) is the last a guest gets
let guestNow = 200;
const linkOffAt = Date.now();
for (let i = 0; i < 75 && guestNow === 200; i++) {
  guestNow = (await fetch(`${BASE}/api/scenes/${sceneId}/public?fresh=${i}`)).status; // NOSONAR S7044 S9382: the local Worker under test, polled in order
  if (guestNow === 200) await sleep(1000); // NOSONAR S9382: polling in order on purpose
}
ok(guestNow === 404, "guest: the snapshot is gone with the link (within the 60 s cache)", { status: guestNow, seconds: Math.round((Date.now() - linkOffAt) / 1000) });
ok(await live(O), "owner: still live throughout");

ok(errors.length === 0, "no page errors", errors.slice(0, 5));
await browser.close();
console.log(failed ? `${failed} FAILED` : "cloud-share: all passed");
process.exit(failed ? 1 : 0);
