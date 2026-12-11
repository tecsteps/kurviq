// Cloud scenes e2e (phase 1, one person): an account with Kurviq cloud on lands in its cloud space
// ("c:<email>"); a scene made there is stored on Kurviq's server (not in Drive), survives a reload,
// shows up in a second tab, keeps its image, and is renamed and deleted on the server. Its History has
// addresses (the panel, a version: reload and Back), the trash is a view of its own (restore, delete
// forever after a confirmation, both at their own URL), and Settings signs out everywhere.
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

// 5b. the scene's panel and a version in its History have addresses: reload and Back show them again
const search = () => P.evaluate(() => window.location.search);
await P.click(".scenes-pill__pen button");
ok(await until(P, () => new URLSearchParams(window.location.search).get("panel") === "scene" && !!document.querySelector(".scenes-flyover")), "the scene's panel has an address", await search());
ok(await until(P, () => document.querySelectorAll(".scenes-history__row").length >= 1, undefined, 120), "its History lists the versions", await P.evaluate(() => document.querySelectorAll(".scenes-history__row").length));
await P.evaluate(() => document.querySelectorAll(".scenes-history__row")[0].click());
ok(await until(P, () => !!new URLSearchParams(window.location.search).get("history") && !!document.querySelector(".scenes-history__item--open .scenes-history__preview img")), "a version opened: its address and its preview", await search());
const versionUrl = await search();
await P.reload({ waitUntil: "domcontentloaded" });
ok(await inSpace(P, space), "reloaded on the version's address");
ok(
  await until(P, () => !!document.querySelector(".scenes-history__item--open .scenes-history__preview img"), undefined, 120),
  "reloaded: the same version is open again, with its preview",
  await search(),
);
ok((await search()) === versionUrl, "reloaded: the address stays", await search());
await P.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});
ok(await until(P, () => new URLSearchParams(window.location.search).get("panel") === "scene" && !new URLSearchParams(window.location.search).has("history") && !document.querySelector(".scenes-history__item--open")), "Back: the version closes, the panel stays", await search());
await P.goForward({ waitUntil: "domcontentloaded" }).catch(() => {});
ok(await until(P, () => !!document.querySelector(".scenes-history__item--open .scenes-history__preview img")), "Forward: the version is open again", await search());
await P.goto(`${BASE}/${encodeURIComponent(NAME)}`, { waitUntil: "domcontentloaded" });
ok(await inSpace(P, space), "back on the scene's own address");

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

// 7. the trash: its own address, the scene with its dates, Restore, Delete forever after a confirmation (also at its own address)
const trashRow = (id) => `[data-trash-scene="${id}"]`;
await P.click(".scenes-pill__open");
await P.waitForSelector("[data-trash-entry]", { timeout: 10_000 }).catch(() => {});
await P.click("[data-trash-entry]").catch((e) => ok(false, "no Trash… in the scene list", String(e)));
ok(await until(P, () => new URLSearchParams(window.location.search).get("dialog") === "trash"), "the trash has an address", await search());
ok(await until(P, (row) => !!document.querySelector(row), trashRow(stored.id)), "the deleted scene is in the trash");
const rowText = await P.evaluate((row) => document.querySelector(row)?.textContent ?? "", trashRow(stored.id));
ok(rowText.includes(RENAMED) && /Deleted .+ · deleted for good in 30 days/.test(rowText), "with when it was deleted and when it goes for good", rowText);
await P.reload({ waitUntil: "domcontentloaded" });
ok(await until(P, (row) => !!document.querySelector(row), trashRow(stored.id)), "reloaded: the trash is open again");
await P.click(`${trashRow(stored.id)} [data-trash-restore]`);
ok(await until(P, () => !!document.querySelector("[data-trash-restored]")), "restored: told so");
ok(await until(P, (row) => !document.querySelector(row), trashRow(stored.id)), "restored: no longer in the trash");
ok(!!(await onServer(P, RENAMED)), "restored: on the server's list again");
ok(await until(P, (name) => window.__scenes.getState().list.some((item) => item.name === name), RENAMED), "restored: in the scene list again", await names(P));
const back = await serverJson(P, stored.id);
ok(back.elements?.some((e) => e.id === "cloudrect1"), "restored with its drawing", back.elements?.map((e) => e.id));
await P.click("[data-trash-restored] button");
ok(await until(P, (name) => window.__scenes.getState().current === name && !new URLSearchParams(window.location.search).has("dialog"), RENAMED), "Open it: the trash closes, the scene opens");

// delete it again, then for good
await P.evaluate((name) => window.__scenes.remove(name), RENAMED).catch((e) => ok(false, "remove threw", String(e)));
ok(await until(P, async (id) => !(await (await fetch("/api/scenes")).json()).scenes.some((s) => s.id === id), stored.id), "deleted again");
await P.goto(`${BASE}/?dialog=trash`, { waitUntil: "domcontentloaded" });
ok(await inSpace(P, space) && (await until(P, (row) => !!document.querySelector(row), trashRow(stored.id))), "the trash's address opens it");
await P.click(`${trashRow(stored.id)} [data-trash-delete]`);
ok(await until(P, (id) => new URLSearchParams(window.location.search).get("scene") === id && !!document.querySelector("[data-trash-confirm-delete]"), stored.id), "Delete forever asks first, at its own address", await search());
ok((await serverJson(P, stored.id).catch(() => null))?.elements !== undefined, "not deleted before the confirmation");
await P.reload({ waitUntil: "domcontentloaded" });
ok(await until(P, () => !!document.querySelector("[data-trash-confirm-delete]")), "reloaded: the confirmation is there again");
await P.click("[data-trash-confirm-delete]");
ok(await until(P, () => document.querySelector("[data-trash-view]")?.getAttribute("data-trash-view") === "list" && !new URLSearchParams(window.location.search).has("scene")), "deleted: back to the trash", await search());
ok(await until(P, (row) => !document.querySelector(row), trashRow(stored.id)), "deleted forever: not in the trash");
const status = await P.evaluate(async (id) => (await fetch(`/api/scenes/${id}`)).status, stored.id);
const inTrash = await P.evaluate(async (id) => (await (await fetch("/api/scenes?trash=1")).json()).scenes.some((s) => s.id === id), stored.id);
ok(status === 404 && !inTrash, "deleted forever on the server", { status, inTrash });
await P.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});
ok(await until(P, () => !!document.querySelector("[data-trash-view]")), "Back after it: the scene is gone, the trash says so", await P.evaluate(() => document.querySelector("[data-trash-view]")?.textContent?.slice(0, 120)));

// 8. Settings: sign out everywhere (another browser of the account too), after a confirmation at its own address
const ctx2 = await browser.createIncognitoBrowserContext();
const R = await ctx2.newPage();
watch(R, "R");
await R.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
await signIn(R, A);
ok(await inSpace(R, space), "another browser of the account signed in");
await P.goto(`${BASE}/?dialog=settings`, { waitUntil: "domcontentloaded" });
ok(await inSpace(P, space), "Settings open");
await P.waitForSelector("[data-sign-out-everywhere]", { timeout: 15_000 }).catch(() => {});
await P.click("[data-sign-out-everywhere]").catch((e) => ok(false, "no Sign out everywhere in Settings", String(e)));
ok(await until(P, () => new URLSearchParams(window.location.search).get("view") === "sign-out-everywhere" && !!document.querySelector("[data-confirm-sign-out-everywhere]")), "Sign out everywhere asks first, at its own address", await search());
await P.reload({ waitUntil: "domcontentloaded" });
ok(await inSpace(P, space) && (await until(P, () => !!document.querySelector("[data-confirm-sign-out-everywhere]"))), "reloaded: the confirmation is there again");
const signedInBefore = await R.evaluate(async () => (await (await fetch("/api/scenes/me")).json()).signedIn);
ok(signedInBefore === true, "the other browser is signed in before");
await P.click("[data-confirm-sign-out-everywhere]");
ok(await until(P, () => !!document.querySelector("[data-signed-out-everywhere]")), "signed out everywhere: told so");
const meAfter = await P.evaluate(async () => (await (await fetch("/api/scenes/me")).json()).signedIn).catch(() => null);
const otherAfter = await R.evaluate(async () => (await (await fetch("/api/scenes/me")).json()).signedIn).catch(() => null);
ok(meAfter === false && otherAfter === false, "both browsers are signed out", { meAfter, otherAfter });
await P.click("[data-signed-out-everywhere] ~ .scenes-row .scenes-btn--primary").catch((e) => ok(false, "no Done", String(e)));
ok(await until(P, () => !localStorage.getItem("kurviq-own-space")?.startsWith("c:") && !!window.__scenes?.getApi()), "Done: this tab shows the signed-out scenes", await P.evaluate(() => localStorage.getItem("kurviq-own-space")).catch(() => "?"));
await ctx2.close();

ok(errors.length === 0, "no page errors", errors);
await browser.close();
console.log(failed ? `cloud home: ${failed} failed` : "cloud home: all good");
process.exit(failed ? 1 : 0);
