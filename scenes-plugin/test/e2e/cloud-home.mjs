// Cloud scenes e2e (phase 1, one person): an account with Kurviq cloud on lands in its cloud space
// ("c:<email>"); a scene made there is stored on Kurviq's server (not in Drive), survives a reload,
// shows up in a second tab, keeps its image, and is renamed and deleted on the server.
// Real Worker (CLOUD_SCENES on, CLOUD_ORIGIN = a local server) + fake Google: KURVIQ_URL
// (default http://localhost:8790), CHROME.
// Usage: node cloud-home.mjs
import { createRequire } from "node:module";
const puppeteer = createRequire(import.meta.url)(new URL("../../../excalidraw/node_modules/puppeteer-core/cjs-entry-core.js", import.meta.url).pathname);

const BASE = process.env.KURVIQ_URL || "http://localhost:8790";
const RUN = Date.now() % 100000;
const A = `cloudann${RUN}@example.test`;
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

/** polls `check` in the page until it is true (false after ~`tries` × 250 ms) */
const until = async (page, check, arg, tries = 120) => {
  for (let i = 0; i < tries; i++) {
    if (await page.evaluate(check, arg).catch(() => false)) return true; // NOSONAR S9382: polling in order on purpose
    await sleep(250); // NOSONAR S9382: polling in order on purpose
  }
  return false;
};
const inSpace = (page, space) =>
  until(page, (space) => localStorage.getItem("kurviq-own-space") === space && !!window.__scenes?.getApi() && !window.__scenes.getState().busy, space);
const names = (page) => page.evaluate(() => window.__scenes.getState().list.map((item) => item.name).filter(Boolean));
/** the server's list of this account's scenes (through the Worker, with the tab's sign-in) */
const serverScenes = (page) => page.evaluate(async () => (await (await fetch("/api/scenes")).json()).scenes ?? []);
const onServer = async (page, name) => {
  for (let i = 0; i < 60; i++) {
    const scenes = await serverScenes(page).catch(() => []); // NOSONAR S9382: polling in order on purpose
    const scene = scenes.find((s) => s.name === name);
    if (scene) return scene;
    await page.evaluate(() => window.__scenes.syncNow?.({ refresh: true })).catch(() => {}); // NOSONAR S9382: polling in order on purpose
    await sleep(500); // NOSONAR S9382: polling in order on purpose
  }
  return null;
};
const serverJson = (page, id) => page.evaluate(async (id) => (await fetch(`/api/scenes/${id}`)).json(), id);

const signIn = async (page, email) => {
  await page.goto(`${BASE}/auth/login?return=${encodeURIComponent("/")}`, { waitUntil: "domcontentloaded" });
  for (let i = 0; i < 3 && page.url().includes("/fake-google/oauth/authorize"); i++) {
    await page.goto(page.url().replace("/authorize", "/approve") + `&email=${encodeURIComponent(email)}`, { waitUntil: "domcontentloaded" }); // NOSONAR S9382: in order on purpose
    await sleep(500); // NOSONAR S9382: in order on purpose
  }
  // an account moves into Kurviq cloud only once it agreed to the cloud's privacy terms (the launch banner, D50): agreed here directly
  await page.evaluate(() => fetch("/api/account/consent", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "2026-12-10" }) })).catch(() => {});
  await page.reload({ waitUntil: "domcontentloaded" });
};

const rect = (id, x) => ({
  id, type: "rectangle", x, y: 100, width: 80, height: 50, angle: 0,
  strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
  roughness: 1, opacity: 100, groupIds: [], frameId: null, index: null, roundness: null, seed: 1, version: 1,
  versionNonce: 1, isDeleted: false, boundElements: null, updated: Date.now(), link: null, locked: false,
});
const draw = (page, elements) =>
  page.evaluate((elements) => {
    const api = window.__scenes.getApi();
    api.updateScene({ elements: [...api.getSceneElements(), ...elements], captureUpdate: "IMMEDIATELY" });
  }, elements);

const ctx = await browser.createIncognitoBrowserContext();
const P = await ctx.newPage();
watch(P, "P");

// 1. sign in: the account's cloud space
await P.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
await signIn(P, A);
const space = `c:${A}`;
ok(await inSpace(P, space), "signed in: in the cloud space", await P.evaluate(() => localStorage.getItem("kurviq-own-space")));
const me = await P.evaluate(async () => (await fetch("/api/scenes/me")).json());
ok(me.enabled === true && me.user?.email === A, "the server knows the account", me);

// 2. a scene with a drawing: stored on the server
const NAME = `Cloud ${RUN}`;
await P.evaluate((name) => window.__scenes.create(name), NAME);
await draw(P, [rect("cloudrect1", 100), rect("cloudrect2", 300)]);
const stored = await onServer(P, NAME);
ok(!!stored, "the scene is on the server", await serverScenes(P));
let content = stored ? await serverJson(P, stored.id) : null;
for (let i = 0; i < 40 && (content?.elements?.length ?? 0) < 2; i++) {
  await sleep(500); // NOSONAR S9382: polling in order on purpose
  content = await serverJson(P, stored.id); // NOSONAR S9382: polling in order on purpose
}
ok(content?.elements?.filter((e) => !e.isDeleted).length === 2, "both rectangles are stored", content?.elements?.map((e) => e.id));
ok(await P.evaluate(() => !document.body.innerText.includes("Google Drive")), "the cloud space doesn't talk about Google Drive");

// 3. reload: the scene comes back with its drawing
await P.goto(`${BASE}/${encodeURIComponent(NAME)}`, { waitUntil: "domcontentloaded" });
ok(await inSpace(P, space), "reloaded: still in the cloud space");
ok(
  await until(P, () => window.__scenes.getApi().getSceneElements().filter((e) => e.id.startsWith("cloudrect")).length === 2),
  "reloaded: both rectangles are back",
);

// 4. a second tab: the same scene, then a change from it reaches the server
const Q = await ctx.newPage();
watch(Q, "Q");
await Q.goto(`${BASE}/${encodeURIComponent(NAME)}`, { waitUntil: "domcontentloaded" });
ok(await inSpace(Q, space), "second tab: in the cloud space");
ok((await names(Q)).includes(NAME), "second tab lists the scene", await names(Q));
ok(await until(Q, () => window.__scenes.getApi().getSceneElements().filter((e) => e.id.startsWith("cloudrect")).length === 2), "second tab shows the drawing");
await draw(Q, [rect("cloudrect3", 500)]);
let three = false;
for (let i = 0; i < 40 && !three; i++) {
  await sleep(500); // NOSONAR S9382: polling in order on purpose
  three = (await serverJson(Q, stored.id)).elements?.some((e) => e.id === "cloudrect3"); // NOSONAR S9382: polling in order on purpose
}
ok(three, "the second tab's change is stored");
await Q.close();

// 5. an image: stored once on the server, served back
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
await P.evaluate((dataURL) => {
  const api = window.__scenes.getApi();
  api.addFiles([{ id: "cloudimg1", mimeType: "image/png", dataURL, created: Date.now() }]);
}, PNG);
await draw(P, [{ ...rect("cloudimage", 700), type: "image", fileId: "cloudimg1", status: "saved", scale: [1, 1], crop: null }]);
let image = null;
for (let i = 0; i < 40 && !image; i++) {
  await sleep(500); // NOSONAR S9382: polling in order on purpose
  image = await P.evaluate(async (id) => { const r = await fetch(`/api/scenes/${id}/files/cloudimg1`); return r.ok ? r.headers.get("content-type") : null; }, stored.id); // NOSONAR S9382: polling in order on purpose
}
ok(image === "image/png", "the image is on the server", image);

// 6. rename and delete: on the server too
const RENAMED = `Cloud renamed ${RUN}`;
await P.evaluate(([from, to]) => window.__scenes.rename(from, to), [NAME, RENAMED]).catch((e) => ok(false, "rename threw", String(e)));
ok(!!(await onServer(P, RENAMED)), "renamed on the server");
await P.evaluate((name) => window.__scenes.remove(name), RENAMED).catch((e) => ok(false, "remove threw", String(e)));
let gone = false;
for (let i = 0; i < 30 && !gone; i++) {
  await sleep(500); // NOSONAR S9382: polling in order on purpose
  gone = !(await serverScenes(P)).some((s) => s.id === stored.id); // NOSONAR S9382: polling in order on purpose
}
ok(gone, "deleted: gone from the server's list");

ok(errors.length === 0, "no page errors", errors);
await browser.close();
console.log(failed ? `cloud home: ${failed} failed` : "cloud home: all good");
process.exit(failed ? 1 : 0);
