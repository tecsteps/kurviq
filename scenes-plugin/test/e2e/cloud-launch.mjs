// Cloud launch e2e (phase 7): the in-app banner that moves a Drive user into Kurviq cloud.
// With CLOUD_SCENES=owner only the owners see it: an owner with two scene files in (fake) Drive
// stays in their Drive space and sees "Kurviq now keeps scenes in its own cloud, with live
// collaboration. Import your 2 scenes from Google Drive."; someone else sees nothing. The move
// has its own address (?dialog=cloud-move: reload, Back, Forward); import and backup are
// pre-selected; one click agrees and moves: the tab lands in the cloud space, the import runs by
// itself, the backup is on, the agreement is stored, and the banner is gone. "Not now" hides it.
// Real Worker with CLOUD_SCENES=owner and CLOUD_OWNERS=$LAUNCH_OWNERS (default
// launch-owner@example.test,launch-later@example.test), CLOUD_ORIGIN = a local server (with
// DRIVE_TOKEN_KEY for the backup), fake Google: KURVIQ_URL (default http://localhost:8790), CHROME.
// The owners' accounts and Drive files of earlier runs are removed first.
// Usage: node cloud-launch.mjs
import { createRequire } from "node:module";
const puppeteer = createRequire(import.meta.url)(new URL("../../../excalidraw/node_modules/puppeteer-core/cjs-entry-core.js", import.meta.url).pathname);

const BASE = process.env.KURVIQ_URL || "http://localhost:8790";
const [OWNER, LATER] = (process.env.LAUNCH_OWNERS || "launch-owner@example.test,launch-later@example.test").split(",");
const RUN = Date.now() % 100000;
const OTHER = `launch-other${RUN}@example.test`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (cond, what, extra) => {
  const detail = extra === undefined ? "" : " " + JSON.stringify(extra).slice(0, 400);
  console.log(`${cond ? "PASS" : "FAIL"} ${what}${detail}`);
  if (!cond) failed++;
};
const admin = (path, body) =>
  fetch(`${BASE}/fake-google/admin/${path}`, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}).then((r) => r.json()); // NOSONAR S8476: test client of the local fake Google

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME || "/Users/fabianwesner/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  headless: "new",
  protocolTimeout: 60_000,
  defaultViewport: { width: 1300, height: 900 },
});
const errors = [];
const watch = (page, tag) => {
  page.on("pageerror", (e) => errors.push(`${tag} PAGEERROR: ${e.message.slice(0, 200)}`));
  page.on("dialog", (d) => d.accept().catch(() => {}));
};
const until = async (page, check, arg, tries = 160) => {
  for (let i = 0; i < tries; i++) {
    if (await page.evaluate(check, arg).catch(() => false)) return true; // NOSONAR S9382: polling in order on purpose
    await sleep(250); // NOSONAR S9382: polling in order on purpose
  }
  return false;
};
const inSpace = (page, space) =>
  until(page, (space) => localStorage.getItem("kurviq-own-space") === space && !!window.__scenes?.getApi() && !window.__scenes.getState().busy, space);
const signIn = async (page, email) => {
  await page.goto(`${BASE}/auth/login?return=${encodeURIComponent("/")}`, { waitUntil: "domcontentloaded" });
  for (let i = 0; i < 3 && page.url().includes("/fake-google/oauth/authorize"); i++) {
    await page.goto(page.url().replace("/authorize", "/approve") + `&email=${encodeURIComponent(email)}`, { waitUntil: "domcontentloaded" }); // NOSONAR S9382: in order on purpose
    await sleep(500); // NOSONAR S9382: in order on purpose
  }
};
const call = (page, method, path, body) =>
  page.evaluate(
    async ([method, path, body]) => {
      const res = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: body === null ? undefined : JSON.stringify(body) });
      return { status: res.status, json: await res.json().catch(() => null) };
    },
    [method, path, body ?? null],
  );
const banner = (page) => page.evaluate(() => document.querySelector("[data-launch-banner]")?.textContent ?? null);
const search = (page) => page.evaluate(() => location.search);

const rect = (id, x) => ({
  id, type: "rectangle", x, y: 100, width: 80, height: 50, angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent",
  fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null,
  index: `a${x}`, roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null,
  updated: 1, link: null, locked: false,
});
const sceneFile = (elements) => JSON.stringify({ type: "excalidraw", version: 2, source: "https://kurviq.com", elements, appState: { viewBackgroundColor: "#ffffff" }, files: {} });
const SCENE_MIME = "application/vnd.excalidraw+json";

/** an owner as if new: no Kurviq account (deleted), no Drive files Kurviq sees, nothing put off in this browser */
const fresh = async (page, email) => {
  await signIn(page, email);
  await call(page, "DELETE", "/api/account", { email });
  // with SERVER_STATE on the sessions go with the account (and its grant is revoked at Google): signed in again
  await signIn(page, email);
  const token = await page.evaluate(async () => (await (await fetch("/auth/token", { method: "POST" })).json()).token);
  const listed = await (await fetch(`${BASE}/fake-google/drive/v3/files?q=${encodeURIComponent("trashed = false")}&fields=files(id)`, { headers: { Authorization: `Bearer ${token}` } })).json(); // NOSONAR S8476: the local fake Google
  for (const file of listed.files ?? []) {
    await admin("delete", { fileId: file.id }); // NOSONAR S9382: in order on purpose
  }
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) if (key.startsWith("kurviq-launch")) localStorage.removeItem(key);
  });
};

// 0. the owner: two scene files in the Kurviq folder of their Drive, no Kurviq account yet
const ctxO = await browser.createIncognitoBrowserContext();
const O = await ctxO.newPage();
watch(O, "O");
await fresh(O, OWNER);
const folder = await admin("write", { email: OWNER, name: "Kurviq", mimeType: "application/vnd.google-apps.folder", content: "", appProperties: { kurviqRoot: "1" } });
await admin("grant", { email: OWNER, fileId: folder.id });
for (const name of [`Plan ${RUN}`, `Notes ${RUN}`]) {
  const file = await admin("write", { email: OWNER, name: `${name}.excalidraw`, mimeType: SCENE_MIME, content: sceneFile([rect(`${name.replaceAll(" ", "")}a`, 0), rect(`${name.replaceAll(" ", "")}b`, 200)]), parents: [folder.id] }); // NOSONAR S9382: in order on purpose
  await admin("grant", { email: OWNER, fileId: file.id }); // NOSONAR S9382: in order on purpose
}
await O.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });

// 1. the owner stays in Drive and sees the banner with the count
ok(await inSpace(O, `a:${OWNER}`), "owner: still in the Drive space (not agreed yet)");
const me = await call(O, "GET", "/api/scenes/me");
ok(me.json?.enabled === true && me.json?.consented === false, "the server offers the cloud, not agreed yet", me.json);
ok(await until(O, () => /Import your 2 scenes from Google Drive\./.test(document.querySelector("[data-launch-banner]")?.textContent ?? "")), "the banner", await banner(O));
ok(((await banner(O)) ?? "").startsWith("Kurviq now keeps scenes in its own cloud, with live collaboration."), "its words");

// 2. someone who isn't an owner: nothing (flag owner)
const ctxN = await browser.createIncognitoBrowserContext();
const N = await ctxN.newPage();
watch(N, "N");
await signIn(N, OTHER);
ok(await inSpace(N, `a:${OTHER}`), "not an owner: in the Drive space");
await sleep(3000);
ok((await banner(N)) === null, "not an owner: no banner");
ok((await call(N, "GET", "/api/scenes/me")).json?.enabled === false, "not an owner: the cloud isn't offered");

// 3. the move by its address: reload, Back, Forward
await O.evaluate(() => [...document.querySelectorAll("[data-launch-banner] button")].find((b) => b.textContent.startsWith("Move to Kurviq cloud"))?.click());
ok(await until(O, () => new URLSearchParams(location.search).get("dialog") === "cloud-move" && !!document.querySelector("[data-cloud-move]")), "?dialog=cloud-move opens the move");
await O.reload({ waitUntil: "domcontentloaded" });
ok(await until(O, () => !!document.querySelector("[data-cloud-move]")), "reload keeps it open");
await O.goBack({ waitUntil: "domcontentloaded" });
ok(await until(O, () => !document.querySelector("[data-cloud-move]") && !!document.querySelector("[data-launch-banner]")), "Back closes it (the banner again)", await search(O));
await O.goForward({ waitUntil: "domcontentloaded" });
ok(await until(O, () => !!document.querySelector("[data-cloud-move]")), "Forward opens it");
const boxes = await O.evaluate(() => [...document.querySelectorAll("[data-cloud-move] input[type=checkbox]")].map((box) => ({ checked: box.checked, label: box.parentElement.textContent })));
ok(boxes.length === 2 && boxes.every((box) => box.checked), "import and backup are pre-selected", boxes);
ok(/Import my 2 scenes from Google Drive/.test(boxes[0]?.label ?? ""), "the import names the count", boxes[0]);
ok(await O.evaluate(() => !!document.querySelector('[data-cloud-move] a[href="/privacy"]')), "it links the privacy terms");

// 4. one click: agreed, moved, imported, backed up
await O.click("[data-cloud-move-confirm]");
ok(await inSpace(O, `c:${OWNER}`), "moved into the cloud space");
ok(await until(O, () => new URLSearchParams(location.search).get("view") === "report" && document.querySelectorAll(".kq-import [data-outcome=imported]").length === 2, undefined, 240), "the import ran by itself: 2 imported", await O.evaluate(() => document.querySelector(".kq-import")?.innerText ?? location.href));
const scenes = (await call(O, "GET", "/api/scenes")).json?.scenes ?? [];
ok(scenes.length === 2, "the server has both scenes", scenes.map((s) => s.name));
const backup = (await call(O, "GET", "/api/drive/backup")).json;
ok(backup?.backup === "on", "the backup is on", backup);
const account = (await call(O, "GET", "/api/account")).json;
ok(/^\d{4}-\d{2}-\d{2}$/.test(account?.consent?.version ?? "") && !!account?.consent?.at, "the agreement is stored with its version", account?.consent);
await O.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
ok(await inSpace(O, `c:${OWNER}`), "after a reload: still in the cloud");
await sleep(2000);
ok((await banner(O)) === null, "no banner any more");

// 5. "Not now": hidden, also after a reload
const ctxL = await browser.createIncognitoBrowserContext();
const L = await ctxL.newPage();
watch(L, "L");
await fresh(L, LATER);
await L.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
ok(await until(L, () => !!document.querySelector("[data-launch-banner]")), "the second owner sees the banner (no Drive scenes: no count)", await banner(L));
ok(!/Import your/.test((await banner(L)) ?? ""), "without scenes it offers no import");
await L.evaluate(() => [...document.querySelectorAll("[data-launch-banner] button")].find((b) => b.textContent === "Not now")?.click());
ok(await until(L, () => !document.querySelector("[data-launch-banner]")), "Not now hides it");
await L.reload({ waitUntil: "domcontentloaded" });
await sleep(3000);
ok((await banner(L)) === null && (await inSpace(L, `a:${LATER}`)), "and it stays hidden after a reload, in Drive");

// clean up: the owners' accounts go (the next run starts fresh)
await call(O, "DELETE", "/api/account", { email: OWNER });
await call(L, "DELETE", "/api/account", { email: LATER });

ok(errors.length === 0, "no page errors", errors);
await browser.close();
console.log(failed ? `cloud launch: ${failed} FAILED` : "cloud launch: all good");
process.exit(failed ? 1 : 0);
