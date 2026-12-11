// Cloud scenes e2e (phase 2, the Drive import): an account with Kurviq cloud opens "Import from Google
// Drive" by its address (?dialog=import), sees its scene files in (fake) Drive, imports them (one with an
// image and a comment, one whose name it has in the cloud already), finds them on the server, imports again
// (unchanged), imports a file changed in Drive (merged), and can only copy a file someone else owns.
// Then the old links of an imported file (concept, "Import": they lead to the imported scene): the owner's
// /s/<driveFileId>/… and short link open the cloud scene; someone without access (signed in or out) gets
// the Drive page as before and learns nothing of the cloud scene (no id, no name); added to the scene, or
// with the scene link-readable, they are led to it too.
// Real Worker (CLOUD_SCENES on, CLOUD_ORIGIN = a local server) + fake Google: KURVIQ_URL
// (default http://localhost:8790), CHROME.
// Usage: node cloud-import.mjs
import { createRequire } from "node:module";
const puppeteer = createRequire(import.meta.url)(new URL("../../../excalidraw/node_modules/puppeteer-core/cjs-entry-core.js", import.meta.url).pathname);

const BASE = process.env.KURVIQ_URL || "http://localhost:8790";
const RUN = Date.now() % 100000;
const A = `importann${RUN}@example.test`;
const B = `importben${RUN}@example.test`;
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
const serverScenes = (page) => page.evaluate(async () => (await (await fetch("/api/scenes")).json()).scenes ?? []);
const serverJson = (page, id) => page.evaluate(async (id) => (await fetch(`/api/scenes/${id}`)).json(), id);
/** the dialog's rows: file id → its state (files view) or newest outcome (report, newest first) */
const rows = (page) =>
  page.evaluate(() =>
    Object.fromEntries([...document.querySelectorAll(".kq-import [data-file]")].reverse().map((row) => [row.dataset.file, row.dataset.state ?? row.dataset.outcome])),
  );
const openDialog = async (page) => {
  await page.goto(`${BASE}/?dialog=import`, { waitUntil: "domcontentloaded" });
  return until(page, () => document.querySelectorAll(".kq-import [data-file]").length > 0);
};
const importPicked = async (page) => {
  await page.evaluate(() => [...document.querySelectorAll(".kq-import button")].find((b) => b.textContent.startsWith("Import "))?.click());
  return until(page, () => new URLSearchParams(location.search).get("view") === "report" && document.querySelectorAll(".kq-import [data-outcome]").length > 0);
};
const click = (page, selector) => page.evaluate((selector) => document.querySelector(selector)?.click(), selector);

// the scene files in Drive (fake Google): content as a Kurviq scene file
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const rect = (id, x, version = 1) => ({
  id, type: "rectangle", x, y: 100, width: 80, height: 50, angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent",
  fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null,
  index: `a${x}`, roundness: null, seed: 1, version, versionNonce: version, isDeleted: false, boundElements: null,
  updated: 1, link: null, locked: false,
});
const comment = { id: `cmt${RUN}x`, thread: `cmt${RUN}x`, text: "Check this", at: Date.now(), u: Date.now(), by: { name: "Ann", key: "0123456789abcdef" }, pin: { x: 10, y: 10 } };
const sceneFile = (elements, extra = {}) =>
  JSON.stringify({ type: "excalidraw", version: 2, source: "https://kurviq.com", elements, appState: { viewBackgroundColor: "#ffffff", kurviqPresentation: true }, files: {}, ...extra });
const withImage = (elements) =>
  sceneFile([...elements, { ...rect(`img${RUN}`, 400), type: "image", fileId: `file${RUN}`, status: "saved", scale: [1, 1], crop: null }], {
    kurviqComments: [comment],
    files: { [`file${RUN}`]: { id: `file${RUN}`, mimeType: "image/png", dataURL: PNG, created: 1 } },
  });
const SCENE_MIME = "application/vnd.excalidraw+json";
const putFile = async (email, name, content, parents) => {
  const file = await admin("write", { email, name: `${name}.excalidraw`, mimeType: SCENE_MIME, content, ...(parents ? { parents } : {}) });
  await admin("grant", { email, fileId: file.id });
  return file;
};

const ctx = await browser.createIncognitoBrowserContext();
const P = await ctx.newPage();
watch(P, "P");

// 0. sign in: the account's cloud space; its Kurviq folder in Drive with two scenes, one of them with an image and a comment
await P.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
await signIn(P, A);
ok(await inSpace(P, `c:${A}`), "signed in: in the cloud space");
const folder = await admin("write", { email: A, name: "Kurviq", mimeType: "application/vnd.google-apps.folder", content: "", appProperties: { kurviqRoot: "1" } });
await admin("grant", { email: A, fileId: folder.id });
const PLAN = `Plan ${RUN}`;
const CLASH = `Clash ${RUN}`;
const plan = await putFile(A, PLAN, withImage([rect(`p1${RUN}`, 0), rect(`p2${RUN}`, 200)]), [folder.id]);
const clash = await putFile(A, CLASH, sceneFile([rect(`c1${RUN}`, 0)]), [folder.id]);
// a cloud scene of that name exists already: the import takes a free one
await P.evaluate(async (name) => fetch("/api/scenes", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) }), CLASH);
// someone else's scene, shared with the user and opened in Kurviq once
const THEIRS = `Theirs ${RUN}`;
const theirs = await putFile(B, THEIRS, sceneFile([rect(`t1${RUN}`, 0), rect(`t2${RUN}`, 100)]));
await admin("share", { fileId: theirs.id, email: A, role: "writer" });
await admin("grant", { email: A, fileId: theirs.id });

// 1. the dialog by its address: the files and where each stands
if (!(await openDialog(P))) {
  ok(false, "?dialog=import opens the dialog with the Drive files", await P.evaluate(() => document.querySelector(".kq-import")?.innerText ?? "no dialog"));
  await browser.close();
  process.exit(1);
}
let states = await rows(P);
ok(states[plan.id] === "new" && states[clash.id] === "new" && states[theirs.id] === "other", "states: new, new, someone else's", states);
const picked = await P.evaluate(() => [...document.querySelectorAll(".kq-import [data-file] .kq-import__pick input:checked")].map((input) => input.closest("[data-file]").dataset.file));
ok(picked.length === 2 && !picked.includes(theirs.id), "the own new files are picked", picked);
// someone else's file picked without "Make my own copy": not imported
await click(P, `[data-file="${theirs.id}"] .kq-import__pick input`);

// 2. import: the report, and the scenes on the server
ok(await importPicked(P), "the import ends in the report (?view=report)");
let outcomes = await rows(P);
ok(outcomes[plan.id] === "imported" && outcomes[clash.id] === "imported" && outcomes[theirs.id] === "notOwner", "report: imported, imported, someone else's", outcomes);
ok(await until(P, () => document.querySelector(".kq-import__access")?.textContent.includes("owner")), "the report lists who had access in Drive");
const scenes = await serverScenes(P);
const planScene = scenes.find((scene) => scene.name === PLAN);
ok(!!planScene, "the scene is on the server", scenes.map((scene) => scene.name));
ok(scenes.some((scene) => scene.name === `${CLASH} (2)`), "a name clash gets a free name", scenes.map((scene) => scene.name));
let content = planScene ? await serverJson(P, planScene.id) : {};
ok(content.elements?.length === 3, "all elements imported", content.elements?.length);
ok(content.kurviqComments?.some((c) => c.id === comment.id), "the comment came along");
ok(content.appState?.kurviqPresentation === true, "the presentation setting came along");
const image = planScene && (await P.evaluate(async ([id, fileId]) => (await fetch(`/api/scenes/${id}/files/${fileId}`)).headers.get("content-type"), [planScene.id, `file${RUN}`]));
ok(image === "image/png", "the image is on the server", image);

// a direct call that claims the other's file as its own: the server asks Google, not the caller
const tokenOf = async (email) => {
  const redirect = "http://localhost/e2e";
  const params = new URLSearchParams({ client_id: "e2e", redirect_uri: redirect, response_type: "code", scope: "openid email https://www.googleapis.com/auth/drive.file", state: "s", email });
  const approved = await fetch(`${BASE}/fake-google/oauth/approve?${params}`, { redirect: "manual" });
  const code = new URL(approved.headers.get("location")).searchParams.get("code");
  const form = new URLSearchParams({ grant_type: "authorization_code", code, client_id: "e2e", client_secret: "fake-secret", redirect_uri: redirect });
  return (await (await fetch(`${BASE}/fake-google/oauth/token`, { method: "POST", body: form })).json()).access_token;
};
const claim = await P.evaluate(
  async ([fileId, md5, token, me]) => {
    const res = await fetch("/api/scenes/import", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Google-Token": token, "X-Kurviq-Account": me },
      body: JSON.stringify({ driveFileId: fileId, name: "Mine now", md5, json: "{}", ownerEmail: me }),
    });
    return { status: res.status, body: await res.json() };
  },
  [theirs.id, theirs.md5Checksum, await tokenOf(A), A],
);
ok(claim.status === 409 && claim.body.notOwner === true && claim.body.owner === B, "claiming someone else's file: only a copy (Google says who owns it)", claim);

// 3. reload and Back: the address keeps the view
await P.reload({ waitUntil: "domcontentloaded" });
ok(await until(P, () => document.querySelectorAll(".kq-import [data-outcome]").length > 0), "reloaded: the report is back");
await P.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});
ok(await until(P, () => !!document.querySelector(".kq-import [data-state]") || !document.querySelector(".kq-import")), "Back leaves the report");

// 4. again: unchanged; then a file changed in Drive: merged
ok(await openDialog(P), "the dialog again");
states = await rows(P);
ok(states[plan.id] === "unchanged" && states[clash.id] === "unchanged", "imported files are unchanged", states);
await click(P, `[data-file="${plan.id}"] .kq-import__pick input`);
ok(await importPicked(P), "importing an unchanged file");
ok((await rows(P))[plan.id] === "unchanged", "unchanged: nothing happened", await rows(P));
await admin("write", { email: A, fileId: plan.id, content: withImage([{ ...rect(`p1${RUN}`, 0), x: 555, version: 2, versionNonce: 22 }, rect(`p3${RUN}`, 300)]) });
ok(await openDialog(P), "the dialog after a change in Drive");
states = await rows(P);
ok(states[plan.id] === "changed", "the file changed in Drive since the import", states);
ok(await importPicked(P), "importing the changed file");
ok((await rows(P))[plan.id] === "merged", "merged", await rows(P));
content = await serverJson(P, planScene.id);
const byId = Object.fromEntries((content.elements ?? []).map((el) => [el.id, el]));
ok(byId[`p1${RUN}`]?.x === 555 && !!byId[`p3${RUN}`] && !byId[`p2${RUN}`], "the Drive changes are in the cloud scene", Object.keys(byId));

// 5. someone else's file: my own copy
ok(await openDialog(P), "the dialog for the copy");
await click(P, `[data-file="${theirs.id}"] .kq-import__pick input`);
await click(P, `[data-file="${theirs.id}"] .kq-import__copy input`);
ok(await importPicked(P), "importing a copy");
ok((await rows(P))[theirs.id] === "copied", "copied", await rows(P));
const copy = (await serverScenes(P)).find((scene) => scene.name === THEIRS);
ok(!!copy && copy.role === "owner", "the copy is the user's own scene", copy);
ok(((await serverJson(P, copy?.id)).elements ?? []).length === 2, "the copy has the elements");

// 6. Drive files are never written by the import (their content)
const after = await admin(`file?fileId=${theirs.id}`);
ok(after.md5Checksum === theirs.md5Checksum && after.headRevisionId === theirs.headRevisionId, "the other's file in Drive is unchanged", after);

// 7. old links of the imported file
const LINK = `/s/${encodeURIComponent(plan.id)}/${encodeURIComponent(PLAN)}`;
/** a path of the test Worker only: never another origin */
const onBase = (path) => {
  const url = new URL(path, BASE);
  if (url.origin !== new URL(BASE).origin) {
    throw new Error(`not the test Worker: ${path}`);
  }
  return url;
};
const sceneId = planScene.id;
/** a page load without a sign-in: where it goes (302) and whether it names the cloud scene */
const signedOut = async (path) => {
  const res = await fetch(onBase(path), { redirect: "manual" });
  const body = res.status === 200 ? await res.text() : "";
  return { status: res.status, location: res.headers.get("location"), names: body.includes(sceneId) || body.includes(PLAN) };
};
const lookup = (page) => page.evaluate(async (id) => (await fetch(`/api/scenes/drive/${id}/scene`)).status, plan.id);
/** opens a link in the page: where the app ends up */
const visit = async (page, path) => {
  await page.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded" });
  await until(page, () => !!window.__scenes?.getApi() && !window.__scenes.getState().busy);
  await sleep(1500);
  await until(page, () => !!window.__scenes?.getApi() && !window.__scenes.getState().busy);
  return page.evaluate(() => ({ path: decodeURIComponent(location.pathname), space: localStorage.getItem("kurviq-space") ?? localStorage.getItem("kurviq-own-space"), current: window.__scenes?.getState().current ?? null, html: document.documentElement.outerHTML }));
};

let out = await signedOut(LINK);
ok(out.status === 200 && !out.location && !out.names, "signed out, the scene private: the Drive page, naming no cloud scene", out);
ok((await fetch(onBase(`/api/scenes/drive/${encodeURIComponent(plan.id)}/scene`))).status === 404, "signed out: the lookup says nothing");

let seen = await visit(P, LINK);
ok(seen.path === `/${PLAN}` && seen.current === PLAN && seen.space === `c:${A}`, "the owner's old link opens the imported cloud scene", { path: seen.path, current: seen.current, space: seen.space });

const Q = await (await browser.createIncognitoBrowserContext()).newPage();
watch(Q, "Q");
await Q.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
await signIn(Q, B);
ok(await inSpace(Q, `c:${B}`), "someone else signed in with Kurviq cloud");
ok((await lookup(Q)) === 404, "without access: the lookup is a 404 like for any file");
seen = await visit(Q, LINK);
ok(seen.path.startsWith(`/s/${plan.id}/`) && !seen.html.includes(sceneId), "without access: the Drive link stays (no cloud scene named)", { path: seen.path, space: seen.space });

// a short link to the imported file (claimed in Drive's time, with the person's Google token)
const SHORT = `imported-${RUN}`;
const claimed = await fetch(`${BASE}/api/pub`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${await tokenOf(A)}`, Origin: BASE },
  body: JSON.stringify({ fileId: plan.id, name: SHORT }),
});
ok(claimed.status === 200, "a short link for the Drive file", claimed.status);
out = await signedOut(`/pub/${SHORT}`);
ok(out.status === 200 && !out.names, "signed out: the short link names no private cloud scene", out);
seen = await visit(P, `/pub/${SHORT}`);
ok(seen.path === `/${PLAN}` && seen.current === PLAN, "the owner's short link opens the cloud scene", { path: seen.path, current: seen.current });

// added to the scene: led there too
const added = await P.evaluate(async ([id, email]) => (await fetch(`/api/scenes/${id}/members`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, role: "read" }) })).status, [sceneId, B]);
ok(added === 200, "the owner adds the other account (Can view)", added);
ok((await lookup(Q)) === 200, "with access: the lookup names the scene");
seen = await visit(Q, LINK);
ok(seen.path.startsWith(`/s/${sceneId}/`) && seen.space === `k:${sceneId}`, "with access: the old link opens the cloud scene", { path: seen.path, space: seen.space });

// link-readable: everyone is led to it, signed out too
const opened = await P.evaluate(async (id) => (await fetch(`/api/scenes/${id}/sharing`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ linkAccess: "read" }) })).status, sceneId);
ok(opened === 200, "the owner opens the link access", opened);
out = await signedOut(LINK);
ok(out.status === 302 && out.location === `/s/${sceneId}/${encodeURIComponent(PLAN)}`, "signed out, link-readable: to the cloud scene's link", out);
out = await signedOut(`${LINK}?present`);
ok(out.location?.endsWith("?present"), "the query comes along", out);
out = await signedOut(`/pub/${SHORT}`);
ok(out.status === 200 && out.names, "the short link names the link-readable cloud scene", out);

ok(errors.length === 0, "no page errors", errors);
await browser.close();
console.log(failed ? `cloud import: ${failed} failed` : "cloud import: all good");
process.exit(failed ? 1 : 0);
