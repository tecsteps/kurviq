// Cloud scenes e2e (phase 5, the Drive backup): an account with Kurviq cloud turns on "Back up my cloud
// scenes to Google Drive" in Settings (?dialog=settings), and its scenes appear as .excalidraw files in the
// folder "Kurviq backup" of its (fake) Drive, byte for byte the scene's file (images embedded, comments
// included). An edit, a rename, the trash and the restore follow; an imported original is never written and a
// backup file is never imported back; a full Drive and a revoked token show in Settings and in the scene list;
// turning it off stops the backup and keeps the files.
// Real Worker (CLOUD_SCENES on, CLOUD_ORIGIN = a local server) + fake Google + the server's jobs process
// with short timings (DRIVE_BACKUP_QUIET_S=2 DRIVE_BACKUP_MAX_S=10 DRIVE_BACKUP_SCAN_S=2, DRIVE_TOKEN_KEY,
// GOOGLE_CLIENT_ID = the Worker's, GOOGLE_CLIENT_SECRET=fake-secret, a BLOB_ORIGIN shared with the app):
// KURVIQ_URL (default http://localhost:8790), CHROME; BACKUP_CHECK: the command of the exit check
// (`node server.mjs --drive-backup-check` with the jobs' environment; the email is appended).
// Usage: node cloud-backup.mjs
import { createRequire } from "node:module";
const puppeteer = createRequire(import.meta.url)(new URL("../../../excalidraw/node_modules/puppeteer-core/cjs-entry-core.js", import.meta.url).pathname);

const BASE = process.env.KURVIQ_URL || "http://localhost:8790";
const RUN = Date.now() % 100000;
const A = `backupann${RUN}@example.test`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (cond, what, extra) => {
  const detail = extra === undefined ? "" : " " + JSON.stringify(extra).slice(0, 400);
  console.log(`${cond ? "PASS" : "FAIL"} ${what}${detail}`);
  if (!cond) failed++;
};
/** the fake Google's admin: GET without a body, POST with one (or the method given) */
const admin = (path, body, method) => {
  const init = { method: method ?? (body ? "POST" : "GET"), headers: { "Content-Type": "application/json" } };
  if (body) init.body = JSON.stringify(body);
  return fetch(`${BASE}/fake-google/admin/${path}`, init).then((r) => r.json()); // NOSONAR S8476: test client of the local fake Google
};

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

/** polls `check` in the page until it is true (false after ~`tries` × 250 ms) */
const until = async (page, check, arg, tries = 160) => {
  for (let i = 0; i < tries; i++) {
    if (await page.evaluate(check, arg).catch(() => false)) return true; // NOSONAR S9382: polling in order on purpose
    await sleep(250); // NOSONAR S9382: polling in order on purpose
  }
  return false;
};
/** polls an async check in this script until it is true */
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
  // an account moves into Kurviq cloud only once it agreed to the cloud's privacy terms (the launch banner, D50): agreed here directly
  await page.evaluate(() => fetch("/api/account/consent", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "2026-12-10" }) })).catch(() => {});
  await page.reload({ waitUntil: "domcontentloaded" });
};

const ctx = await browser.createIncognitoBrowserContext();
const P = await ctx.newPage();
watch(P, "P");

/** a request of the page (its session cookie) */
const call = (method, path, body) =>
  P.evaluate(
    async ([method, path, body, me]) => {
      const res = await fetch(path, { method, headers: { "Content-Type": "application/json", "X-Kurviq-Account": me }, body: body === null ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null; // not JSON (a scene's text is checked as text)
      }
      return { status: res.status, text, json, version: res.headers.get("x-kurviq-version") };
    },
    [method, path, body ?? null, A],
  );
const status = async () => (await call("GET", "/api/drive/backup")).json;
/** the page's Google access token (the same grant the server's refresh token belongs to) */
const googleToken = async () => (await P.evaluate(async () => (await (await fetch("/auth/token", { method: "POST" })).json()).token));
const drive = async (path) => {
  const res = await fetch(`${BASE}/fake-google/drive/v3${path}`, { headers: { Authorization: `Bearer ${await googleToken()}` } }); // NOSONAR S8476: test client of the local fake Google
  return path.includes("alt=media") ? res.text() : res.json();
};
const folderId = (st) => decodeURIComponent((st?.folderUrl ?? "").split("/").pop());
/** the backup files in the folder (also those in the bin) */
const backupFiles = async (folder) => {
  const query = encodeURIComponent(`'${folder}' in parents`);
  return (await drive(`/files?q=${query}&fields=${encodeURIComponent("files(id,name,trashed,md5Checksum,appProperties)")}`)).files ?? [];
};
const fileOfScene = async (folder, sceneId) => (await backupFiles(folder)).find((file) => file.appProperties?.kurviqScene === sceneId) ?? null;
const sceneText = async (id) => (await call("GET", `/api/scenes/${id}`)).text;
/** JSON with its object keys sorted (the open room keeps a scene's keys as sent, Postgres's jsonb as it sorts them) */
const canonical = (text) => {
  const sorted = (value) => {
    if (Array.isArray(value)) return value.map(sorted);
    if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort((a, b) => a.localeCompare(b)).map((key) => [key, sorted(value[key])]));
    return value;
  };
  return JSON.stringify(sorted(JSON.parse(text)));
};
/** the file in Drive is the scene's file as the server serves it now (same content: elements, images, comments, settings) */
const mirrored = async (folder, sceneId) => {
  const file = await fileOfScene(folder, sceneId);
  return !!file && !file.trashed && canonical(await drive(`/files/${file.id}?alt=media`)) === canonical(await sceneText(sceneId));
};

// scene content: an image and a comment
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const rect = (id, x, version = 1) => ({
  id, type: "rectangle", x, y: 100, width: 80, height: 50, angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent",
  fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null,
  index: `a${x}`, roundness: null, seed: 1, version, versionNonce: version, isDeleted: false, boundElements: null,
  updated: 1, link: null, locked: false,
});
const comment = { id: `cmt${RUN}`, thread: `cmt${RUN}`, text: "Check this", at: Date.now(), u: Date.now(), by: { name: "Ann", key: "0123456789abcdef" }, pin: { x: 10, y: 10 } };
const sceneFile = (elements, extra = {}) => JSON.stringify({ type: "excalidraw", version: 2, source: "https://kurviq.com", elements, appState: { viewBackgroundColor: "#ffffff" }, files: {}, ...extra });
const withImage = (elements) =>
  sceneFile([...elements, { ...rect(`img${RUN}`, 400), type: "image", fileId: `file${RUN}`, status: "saved", scale: [1, 1], crop: null }], {
    kurviqComments: [comment],
    files: { [`file${RUN}`]: { id: `file${RUN}`, mimeType: "image/png", dataURL: PNG, created: 1 } },
  });
const SCENE_MIME = "application/vnd.excalidraw+json";

// 0. sign in; a cloud scene with an image and a comment; an imported Drive file (its original must stay untouched)
await P.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
await signIn(P, A);
ok(await inSpace(P, `c:${A}`), "signed in: in the cloud space");
const NAME = `Backup ${RUN}`;
const created = await call("POST", "/api/scenes", { name: NAME, json: withImage([rect(`r1${RUN}`, 0), rect(`r2${RUN}`, 200)]) });
ok(created.status === 201, "a cloud scene with an image and a comment", created.json);
const sceneId = created.json?.id;
const original = await admin("write", { email: A, name: `Imported ${RUN}.excalidraw`, mimeType: SCENE_MIME, content: sceneFile([rect(`o1${RUN}`, 0)]) });
await admin("grant", { email: A, fileId: original.id });
const imported = await P.evaluate(
  async ([fileId, md5, json, name, token, me]) => {
    const res = await fetch("/api/scenes/import", { method: "POST", headers: { "Content-Type": "application/json", "X-Google-Token": token, "X-Kurviq-Account": me }, body: JSON.stringify({ driveFileId: fileId, name, md5, json }) });
    return { status: res.status, body: await res.json() };
  },
  [original.id, original.md5Checksum, sceneFile([rect(`o1${RUN}`, 0)]), `Imported ${RUN}`, await googleToken(), A],
);
ok(imported.status === 200 && imported.body.status === "imported", "a Drive file imported as a cloud scene", imported);

// 1. Settings by its address; the backup is off
await P.goto(`${BASE}/?dialog=settings`, { waitUntil: "domcontentloaded" });
ok(await until(P, () => document.querySelector(".kq-settings [data-backup]")?.dataset.backup === "off"), "?dialog=settings opens Settings: the backup is off");
ok(await P.evaluate(() => document.querySelector(".kq-settings input[role=switch]")?.checked === false), "the switch is off");

// 2. turn it on: the files appear in "Kurviq backup", byte for byte the scenes' files
await P.click(".kq-settings input[role=switch]");
ok(await until(P, () => document.querySelector(".kq-settings [data-backup]")?.dataset.backup === "on"), "turned on");
let st = await status();
ok(st.backup === "on" && st.error === null, "the server says on", st);
ok(await eventually(async () => (await status()).scenes?.done === 2), "both scenes backed up", await status());
st = await status();
const folder = folderId(st);
ok(!!folder, "the folder Kurviq backup exists", st.folderUrl);
const folderMeta = await drive(`/files/${folder}?fields=name,mimeType`);
ok(folderMeta.name === "Kurviq backup", "the folder is named Kurviq backup", folderMeta);
let file = await fileOfScene(folder, sceneId);
ok(file?.name === `${NAME}.excalidraw`, "the scene's file is in the folder", file);
ok(await mirrored(folder, sceneId), "the file is the scene's file (the same content)");
const content = JSON.parse(await drive(`/files/${file.id}?alt=media`));
ok(content.files?.[`file${RUN}`]?.dataURL === PNG && content.kurviqComments?.[0]?.id === comment.id, "the image is embedded and the comment included");
ok((await backupFiles(folder)).length === 2, "the imported scene got its own backup file", (await backupFiles(folder)).map((f) => f.name));
ok(await until(P, () => /backed up/.test(document.querySelector(".kq-settings [data-progress]")?.textContent ?? "")), "Settings says how far the backup is");

// 3. an edit: the file follows
let version = created.json.version;
const edit = async (x) => {
  const saved = await call("PUT", `/api/scenes/${sceneId}`, { json: withImage([rect(`r1${RUN}`, 0), { ...rect(`r2${RUN}`, 200), x, version: x, versionNonce: x }]), base: version, batch: `e2e-${RUN}-${x}` });
  version = saved.json?.version ?? version;
  return saved;
};
const edited = await edit(333);
ok(edited.status === 200, "an edit", edited.json);
ok(await eventually(() => mirrored(folder, sceneId)), "the file has the edit");
ok(JSON.parse(await drive(`/files/${file.id}?alt=media`)).elements.some((el) => el.x === 333), "the edit is in Drive");

// 4. rename, trash, restore
const renamed = await call("PATCH", `/api/scenes/${sceneId}`, { name: `${NAME} renamed` });
ok(renamed.status === 200, "renamed", renamed.json);
ok(await eventually(async () => (await fileOfScene(folder, sceneId))?.name === `${NAME} renamed.excalidraw`), "the file is renamed");
const trashed = await call("DELETE", `/api/scenes/${sceneId}?base=${version}`);
ok(trashed.status === 200, "to the trash", trashed.json);
ok(await eventually(async () => (await fileOfScene(folder, sceneId))?.trashed === true), "the file is in Drive's bin");
const restored = await call("PATCH", `/api/scenes/${sceneId}`, { trashed: false });
ok(restored.status === 200, "restored", restored.json);
ok(await eventually(async () => (await fileOfScene(folder, sceneId))?.trashed === false), "the file is out of the bin");

// 5. the imported original is never written; a backup file is never imported back
const afterOriginal = await admin(`file?fileId=${original.id}`);
ok(afterOriginal.md5Checksum === original.md5Checksum && afterOriginal.headRevisionId === original.headRevisionId, "the imported original is unchanged", afterOriginal);
await P.goto(`${BASE}/?dialog=import`, { waitUntil: "domcontentloaded" });
await until(P, () => document.querySelectorAll(".kq-import [data-file]").length > 0 || /no scenes/i.test(document.querySelector(".kq-import")?.textContent ?? ""));
const listed = await P.evaluate(() => [...document.querySelectorAll(".kq-import [data-file]")].map((row) => row.dataset.file));
const backupIds = (await backupFiles(folder)).map((f) => f.id);
ok(listed.includes(original.id) && !listed.some((id) => backupIds.includes(id)), "the import lists the original, never a backup file", { listed, backupIds });
file = await fileOfScene(folder, sceneId);
const importBack = await P.evaluate(
  async ([fileId, md5, token, me]) => {
    const res = await fetch("/api/scenes/import", { method: "POST", headers: { "Content-Type": "application/json", "X-Google-Token": token, "X-Kurviq-Account": me }, body: JSON.stringify({ driveFileId: fileId, name: "Back again", md5, json: "{}" }) });
    return { status: res.status, body: await res.json() };
  },
  [file.id, file.md5Checksum, await googleToken(), A],
);
ok(importBack.status === 409 && importBack.body.backupFile === true, "importing a backup file is refused", importBack);

// 6. a full Drive: shown, retried; "Try again now" after space was freed
await admin("faults", { status: 403, reason: "storageQuotaExceeded", path: "/upload/", count: 50 });
await edit(444);
ok(await eventually(async () => (await status()).error?.kind === "quota"), "a full Drive is noted", await status());
await P.goto(`${BASE}/?dialog=settings`, { waitUntil: "domcontentloaded" });
ok(await until(P, () => document.querySelector(".kq-settings [data-problem]")?.dataset.problem === "quota"), "Settings shows the full Drive");
ok(await P.evaluate(() => /full/.test(document.querySelector(".kq-settings [data-problem]")?.textContent ?? "")), "in words");
await P.evaluate(() => document.querySelector(".scenes-pill__open")?.click());
ok(await until(P, () => !!document.querySelector("[data-backup-notice]")), "the scene list shows the problem");
await P.evaluate(() => document.querySelector(".scenes-pill__open")?.click()); // the list closed again (Escape would close Settings too)
await admin("faults", null, "DELETE");
await P.evaluate(() => [...document.querySelectorAll(".kq-settings button")].find((b) => b.textContent === "Try again now")?.click());
ok(await eventually(async () => (await status()).error === null), "tried again: no problem any more", await status());
ok(await eventually(() => mirrored(folder, sceneId)), "the file has the edit made while Drive was full");

// 7. the token revoked (Kurviq removed at Google): stopped, shown; signing in again and turning it on again resumes
await admin("revoke", { email: A });
await edit(555);
ok(await eventually(async () => (await status()).error?.kind === "revoked"), "a revoked token is noted", await status());
await P.goto(`${BASE}/?dialog=settings`, { waitUntil: "domcontentloaded" });
ok(await until(P, () => document.querySelector(".kq-settings [data-problem]")?.dataset.problem === "revoked"), "Settings shows the revoked access");
await signIn(P, A);
await P.goto(`${BASE}/?dialog=settings`, { waitUntil: "domcontentloaded" });
ok(await until(P, () => [...document.querySelectorAll(".kq-settings button")].some((b) => b.textContent === "Turn the backup on again")), "offers to turn it on again");
await P.evaluate(() => [...document.querySelectorAll(".kq-settings button")].find((b) => b.textContent === "Turn the backup on again")?.click());
ok(await eventually(async () => (await status()).error === null), "on again after a new sign-in", await status());
ok(await eventually(() => mirrored(folder, sceneId)), "the edit made while revoked reached Drive");

// 8. reload and Back keep the address
await P.reload({ waitUntil: "domcontentloaded" });
ok(await until(P, () => document.querySelector(".kq-settings [data-backup]")?.dataset.backup === "on"), "reloaded: Settings is back");
await P.evaluate(() => [...document.querySelectorAll(".kq-settings button")].find((b) => b.textContent === "Done")?.click());
ok(await until(P, () => !document.querySelector(".kq-settings") && !location.search.includes("dialog=settings")), "Done closes Settings (and its address)");
await P.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});
ok(await until(P, () => !!document.querySelector(".kq-settings")), "Back opens it again");

// the exit check (server.mjs --drive-backup-check <email>, in the jobs container), when BACKUP_CHECK names the command
if (process.env.BACKUP_CHECK) {
  ok(await eventually(async () => (await status()).scenes?.done === 2), "all backed up before the check", await status());
  const { spawnSync } = await import("node:child_process");
  const run = spawnSync(process.env.BACKUP_CHECK, [A], { shell: true, encoding: "utf8" });
  const lines = run.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const sceneLines = lines.filter((line) => line.kind === "scene");
  ok(run.status === 0 && sceneLines.length === 2 && sceneLines.every((line) => line.state === "ok"), "the exit check: every Drive file equals its scene", lines);
  ok(lines.some((line) => line.kind === "import" && line.driveFileId === original.id && line.md5Now === line.md5AtImport), "the exit check: the imported original is unchanged");
}

// 8b. a big scene (over 5 MB, the most Google takes as one multipart upload): written with a resumable upload
const bigText = "Kurviq ".repeat(64_000); // 448 KB, twice per element (text, originalText): under the server's 1 MB per element
const bigTexts = Array.from({ length: 8 }, (_, i) => ({ ...rect(`big${i}${RUN}`, i * 100), type: "text", text: bigText, originalText: bigText, fontSize: 20, fontFamily: 5, textAlign: "left", verticalAlign: "top", containerId: null, lineHeight: 1.25, autoResize: true }));
const big = await call("POST", "/api/scenes", { name: `Big ${RUN}`, json: sceneFile(bigTexts) }); // 7.2 MB
ok(big.status === 201, "a scene of over 5 MB", big.json);
ok(await eventually(() => mirrored(folder, big.json?.id)), "its file is in Drive and equals the scene");
const uploads = JSON.stringify(await admin("log?kind=request&limit=500"));
ok(uploads.includes("uploadType=resumable") && uploads.includes("upload_id="), "it went up as a resumable upload (session, then the content)");
const bigGone = await call("DELETE", `/api/scenes/${big.json?.id}?forever=1`);
ok(bigGone.status === 200, "the big scene deleted for good", bigGone.json);
ok(await eventually(async () => (await backupFiles(folder)).find((f) => f.appProperties?.kurviqScene === big.json?.id)?.trashed === true), "its file went to Drive's bin");

// 9. turn it off: no more writes, the files stay
await P.click(".kq-settings input[role=switch]");
ok(await until(P, () => document.querySelector(".kq-settings [data-backup]")?.dataset.backup === "off"), "turned off");
const before = await drive(`/files/${file.id}?alt=media`);
await edit(666);
await sleep(8_000);
ok((await drive(`/files/${file.id}?alt=media`)) === before, "off: an edit is not written any more");
const kept = (await backupFiles(folder)).filter((f) => f.appProperties?.kurviqScene !== big.json?.id);
ok(kept.length === 2 && kept.every((f) => !f.trashed), "off: the files stay in Drive", kept.map((f) => f.name));

ok(errors.length === 0, "no page errors", errors);
await browser.close();
console.log(failed ? `cloud backup: ${failed} failed` : "cloud backup: all good");
process.exit(failed ? 1 : 0);
