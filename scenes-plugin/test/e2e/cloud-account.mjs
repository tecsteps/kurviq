// Cloud account e2e (phase 7): "Download all my scenes" and "Delete my account" in Settings.
// A owns two scenes (one with an image and a comment, link-readable, shared with B; one in the
// trash) and has the Drive backup on. Settings shows A's usage; ?dialog=settings&view=export
// downloads a zip with both scenes and account.json; ?dialog=settings&view=delete-account asks
// for A's address, then deletes: A's scenes, B's access, the public snapshot are gone, the
// backup file in Drive is untouched, the browser is signed out, and signing in again starts empty.
// Real Worker (CLOUD_SCENES on, CLOUD_ORIGIN = a local server with the jobs process and
// DRIVE_TOKEN_KEY, BLOB_ORIGIN = the Worker) + fake Google: KURVIQ_URL (default
// http://localhost:8790), CHROME. docs/server/RUNBOOK.md ("Local development") says how.
// Usage: node cloud-account.mjs
import { createRequire } from "node:module";
import { inflateRawSync } from "node:zlib";
const puppeteer = createRequire(import.meta.url)(new URL("../../../excalidraw/node_modules/puppeteer-core/cjs-entry-core.js", import.meta.url).pathname);

const BASE = process.env.KURVIQ_URL || "http://localhost:8790";
const RUN = Date.now() % 100000;
const A = `acct-a${RUN}@example.test`;
const B = `acct-b${RUN}@example.test`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (cond, what, extra) => {
  const detail = extra === undefined ? "" : " " + JSON.stringify(extra).slice(0, 400);
  console.log(`${cond ? "PASS" : "FAIL"} ${what}${detail}`);
  if (!cond) failed++;
};
const admin = (path) => fetch(`${BASE}/fake-google/admin/${path}`).then((r) => r.json()); // NOSONAR S8476: test client of the local fake Google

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
const eventually = async (check, tries = 160) => {
  for (let i = 0; i < tries; i++) {
    if (await check().catch(() => false)) return true; // NOSONAR S9382: polling in order on purpose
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
  // agreed to the cloud's privacy terms directly (the banner has its own e2e, cloud-launch.mjs)
  await page.evaluate(() => fetch("/api/account/consent", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "2026-12-11" }) })).catch(() => {});
  await page.reload({ waitUntil: "domcontentloaded" });
};
/** a request of the page (its session cookie) */
const call = (page, method, path, body) =>
  page.evaluate(
    async ([method, path, body]) => {
      const res = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: body === null ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { status: res.status, json };
    },
    [method, path, body ?? null],
  );
/** the entries of a zip (central directory), names → text */
const unzip = (zip) => {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    const compressed = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const offset = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
    files.set(name, inflateRawSync(zip.subarray(start, start + compressed)).toString("utf8"));
    at += 46 + nameLength;
  }
  return files;
};

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const rect = (id, x) => ({
  id, type: "rectangle", x, y: 100, width: 80, height: 50, angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent",
  fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null,
  index: `a${x}`, roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null,
  updated: 1, link: null, locked: false,
});
const comment = { id: `cmt${RUN}`, thread: `cmt${RUN}`, text: "Check this", at: Date.now(), u: Date.now(), by: { name: "Ann", key: "0123456789abcdef" }, pin: { x: 10, y: 10 } };
const KEEP = `Keep ${RUN}`;
const OLD = `Old ${RUN}`;
const keepJson = JSON.stringify({
  type: "excalidraw", version: 2, source: "https://kurviq.com",
  elements: [rect(`r1${RUN}`, 0), { ...rect(`img${RUN}`, 200), type: "image", fileId: `file${RUN}`, status: "saved", scale: [1, 1], crop: null }],
  appState: { viewBackgroundColor: "#ffffff" }, kurviqComments: [comment],
  files: { [`file${RUN}`]: { id: `file${RUN}`, mimeType: "image/png", dataURL: PNG, created: 1 } },
});

const ctxA = await browser.createIncognitoBrowserContext();
const P = await ctxA.newPage();
watch(P, "A");
const ctxB = await browser.createIncognitoBrowserContext();
const Q = await ctxB.newPage();
watch(Q, "B");

// 0. A and B signed in; A's scenes, shared, public, one in the trash; the backup on
await signIn(P, A);
ok(await inSpace(P, `c:${A}`), "A: in the cloud space");
await signIn(Q, B);
ok(await inSpace(Q, `c:${B}`), "B: in the cloud space");
const keep = await call(P, "POST", "/api/scenes", { name: KEEP, json: keepJson });
const old = await call(P, "POST", "/api/scenes", { name: OLD, json: JSON.stringify({ type: "excalidraw", elements: [rect(`o1${RUN}`, 0)], appState: {}, files: {} }) });
ok(keep.status === 201 && old.status === 201, "A made two scenes", [keep, old]);
const keepId = keep.json.id;
ok((await call(P, "DELETE", `/api/scenes/${old.json.id}`)).status === 200, "one of them to the trash");
ok((await call(P, "PATCH", `/api/scenes/${keepId}/sharing`, { linkAccess: "read" })).status === 200, "the other one: anyone with the link can view");
ok((await call(P, "POST", `/api/scenes/${keepId}/members`, { email: B, role: "write" })).status === 200, "and B may edit it");
ok(await eventually(async () => (await call(Q, "GET", "/api/scenes")).json.scenes.some((s) => s.id === keepId)), "B sees it in Shared with me");
ok(await eventually(async () => (await fetch(`${BASE}/api/scenes/${keepId}/public`)).status === 200), "its public snapshot is there"); // NOSONAR S8476: the local Worker
const on = await call(P, "PUT", "/api/drive/backup");
ok(on.status === 200 && on.json.backup === "on", "A's Drive backup on", on.json);
ok(await eventually(async () => (await call(P, "GET", "/api/drive/backup")).json.scenes?.done === 1, 240), "the scene is backed up to Drive");
const folder = decodeURIComponent(((await call(P, "GET", "/api/drive/backup")).json.folderUrl ?? "").split("/").pop());
const token = await P.evaluate(async () => (await (await fetch("/auth/token", { method: "POST" })).json()).token);
const query = encodeURIComponent(`'${folder}' in parents`);
const listed = await (await fetch(`${BASE}/fake-google/drive/v3/files?q=${query}&fields=${encodeURIComponent("files(id,name,trashed,md5Checksum)")}`, { headers: { Authorization: `Bearer ${token}` } })).json(); // NOSONAR S8476: the local fake Google
const backupFile = listed.files?.[0];
ok(!!backupFile && !backupFile.trashed, "the backup file is in Drive", listed);

// 1. Settings: usage, then the download by its address
await P.goto(`${BASE}/?dialog=settings`, { waitUntil: "domcontentloaded" });
ok(await until(P, () => /2 of 2,000 scenes/.test(document.querySelector(".kq-settings [data-usage]")?.textContent ?? "")), "Settings shows A's usage", await P.evaluate(() => document.querySelector(".kq-settings [data-account-section]")?.innerText));
await P.evaluate(() => [...document.querySelectorAll(".kq-settings button")].find((b) => b.textContent.startsWith("Download all my scenes"))?.click());
ok(await until(P, () => new URLSearchParams(location.search).get("view") === "export" && !!document.querySelector("[data-export-download]")), "?dialog=settings&view=export: the download");
await P.reload({ waitUntil: "domcontentloaded" });
ok(await until(P, () => document.querySelector(".kq-settings")?.dataset.settingsView === "export"), "reload keeps the view");
const href = await P.evaluate(() => document.querySelector("[data-export-download]").getAttribute("href"));
const zipB64 = await P.evaluate(async (href) => {
  const res = await fetch(href);
  const bytes = new Uint8Array(await res.arrayBuffer());
  let text = "";
  for (const byte of bytes) text += String.fromCodePoint(byte);
  return { status: res.status, type: res.headers.get("content-type"), disposition: res.headers.get("content-disposition"), data: btoa(text) };
}, href);
ok(zipB64.status === 200 && zipB64.type === "application/zip" && /attachment; filename="kurviq-scenes-\d{4}-\d{2}-\d{2}\.zip"/.test(zipB64.disposition), "the download is a zip", { ...zipB64, data: undefined });
const files = unzip(Buffer.from(zipB64.data, "base64"));
ok(files.has(`scenes/${KEEP}.excalidraw`) && files.has(`trash/${OLD}.excalidraw`) && files.has("account.json"), "it holds both scenes (the trash in trash/) and account.json", [...files.keys()]);
const kept = JSON.parse(files.get(`scenes/${KEEP}.excalidraw`) ?? "{}");
ok(kept.files?.[`file${RUN}`]?.dataURL === PNG && kept.kurviqComments?.[0]?.id === comment.id && kept.elements?.length === 2, "the scene file has its image and comment");
const about = JSON.parse(files.get("account.json") ?? "{}");
ok(about.account?.email === A && about.scenes?.find((s) => s.name === KEEP)?.people?.[0]?.email === B && about.driveBackup?.on === true, "account.json: the account, who it was shared with, the backup", about);
await P.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});

// 2. delete: its own address, typed; a wrong one keeps the button off
await P.goto(`${BASE}/?dialog=settings&view=delete-account`, { waitUntil: "domcontentloaded" });
ok(await until(P, () => !!document.querySelector("[data-delete-confirm]")), "?dialog=settings&view=delete-account: the deletion");
const text = await P.evaluate(() => document.querySelector(".kq-settings").innerText);
ok(/Google Drive is not touched/.test(text) && /15 days/.test(text), "it says Drive is not touched and when backups expire");
await P.type("[data-delete-confirm]", "someone@example.test");
ok(await P.evaluate(() => document.querySelector("[data-delete-account]").disabled), "a wrong address: the button stays off");
await P.evaluate(() => {
  const input = document.querySelector("[data-delete-confirm]");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "");
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
await P.type("[data-delete-confirm]", A.toUpperCase());
ok(await P.evaluate(() => !document.querySelector("[data-delete-account]").disabled), "its own address (any case): the button is on");
await P.click("[data-delete-account]");
ok(await until(P, () => !!document.querySelector("[data-account-deleted]") || location.search === ""), "deleted");

// 3. after: signed out here; the server forgot A's scenes; B lost access; the snapshot is gone; Drive untouched
ok(await until(P, () => document.readyState === "complete" && location.pathname === "/" && !new URLSearchParams(location.search).get("dialog")), "back to the start");
const me = await P.evaluate(async () => (await (await fetch("/api/scenes/me")).json()));
ok(me.signedIn === false, "signed out (everywhere)", me);
ok(await eventually(async () => !(await call(Q, "GET", "/api/scenes")).json.scenes.some((s) => s.id === keepId)), "B no longer has A's scene");
ok((await call(Q, "GET", `/api/scenes/${keepId}`)).status === 404, "and can't open it");
ok(await eventually(async () => (await fetch(`${BASE}/api/scenes/${keepId}/public`)).status === 404, 300), "the public snapshot is gone (the edge's cache: 60 s)"); // NOSONAR S8476: the local Worker
const afterFile = await admin(`file?fileId=${backupFile.id}`);
ok(afterFile.md5Checksum === backupFile.md5Checksum && afterFile.trashed !== true, "the backup file in Drive is untouched", afterFile);
const leftInBrowser = await P.evaluate((space) => localStorage.getItem(`excalidraw-scenes@${space}`), `c:${A}`);
ok(leftInBrowser === null, "this browser forgot A's cloud scenes");

// 4. signing in again (another browser): a new, empty account (the banner would ask again)
const ctxA2 = await browser.createIncognitoBrowserContext();
const P2 = await ctxA2.newPage();
watch(P2, "A2");
await signIn(P2, A);
const again = await call(P2, "GET", "/api/account");
ok(again.status === 200 && again.json.usage.scenes === 0 && again.json.consent?.version === "2026-12-11", "signed in again: an empty account", again.json);
await call(P2, "DELETE", "/api/account", { email: A });
await call(Q, "DELETE", "/api/account", { email: B });

ok(errors.length === 0, "no page errors", errors);
await browser.close();
console.log(failed ? `cloud account: ${failed} FAILED` : "cloud account: all good");
process.exit(failed ? 1 : 0);
