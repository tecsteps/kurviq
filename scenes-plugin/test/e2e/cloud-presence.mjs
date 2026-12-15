// Cloud scenes e2e: who is who in a room, and a link without access (2026-12-15).
//   1 the owner O shares a cloud scene with E (Can edit, added by email) and with anyone with the
//     link (Can view); L opens it through the link only. O and E see the others with their
//     account ("<name> · <domain>"); L sees names only (the server sends L no accounts);
//   2 an agent works through E's tab (window.__agentCommand, as the MCP sends it): O and L see E
//     as "<name> · … · agent working here" with the robot badge; the agent's own avatar is an
//     inline robot;
//   3 a stranger S (signed in, no access, the link switched off) opens /s/<id>/<name>: the URL
//     stays, a dialog says "You don't have access to "<name>"", "You're signed in as <email>",
//     offers "Switch account" and "Go to my scenes"; a reload shows the same; "Go to my scenes"
//     leaves the link (Back brings the dialog again). Nothing of the scene reaches S;
//   4 signed out, the same link offers to sign in.
// Screenshots of each new state go to SHOTS (default /tmp).
// Real Worker (CLOUD_SCENES on, CLOUD_ORIGIN = a local server) + fake Google: KURVIQ_URL
// (default http://localhost:8790), CHROME. Usage: node cloud-presence.mjs
import { createRequire } from "node:module";
const puppeteer = createRequire(import.meta.url)(new URL("../../../excalidraw/node_modules/puppeteer-core/cjs-entry-core.js", import.meta.url).pathname);

const BASE = process.env.KURVIQ_URL || "http://localhost:8790";
const SHOTS = process.env.SHOTS || "/tmp";
const RUN = Date.now() % 100000;
const OWNER = `owner${RUN}@gmail.example`;
const EDITOR = `owner${RUN}@enstoke.example`;
const LINKED = `linked${RUN}@example.test`;
const STRANGER = `stranger${RUN}@example.org`;
const NAME = `Sani ${RUN}`;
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
  until(page, (space) => !!window.__scenes?.getApi() && !window.__scenes.getState().busy && (space === undefined || (localStorage.getItem("kurviq-space") ?? localStorage.getItem("kurviq-own-space")) === space), space);
const live = (page) => until(page, () => window.__cloudLive?.getView().status === "live");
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
  await page.evaluate(() => fetch("/api/account/consent", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "2026-12-11" }) })).catch(() => {});
  await page.reload({ waitUntil: "domcontentloaded" });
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
  if (email) await signIn(page, email);
  return page;
};

/** the people a tab shows (not itself, not agents) */
const peopleIn = (page) =>
  page.evaluate(() =>
    [...window.__scenes.getApi().getAppState().collaborators.entries()]
      .filter(([key, c]) => !key.endsWith(":agent") && !c.isCurrentUser)
      .map(([, c]) => ({ username: c.username, avatarUrl: (c.avatarUrl ?? "").slice(0, 30) })),
  );

// 1. the owner's scene, shared with the editor (by email) and with anyone with the link (view)
const O = await person("owner", OWNER);
await O.evaluate((name) => window.__scenes.create(name), NAME);
await draw(O, [rect("r1", 100)]);
let sceneId = null;
for (let i = 0; i < 60 && !sceneId; i++) {
  await O.evaluate(() => window.__scenes.syncNow?.({ refresh: true })).catch(() => {}); // NOSONAR S9382: polling in order on purpose
  await sleep(500); // NOSONAR S9382: polling in order on purpose
  sceneId = ((await api(O, "GET", "/api/scenes")).body?.scenes ?? []).find((s) => s.name === NAME)?.id ?? null; // NOSONAR S9382: polling in order on purpose
}
ok(!!sceneId, "owner: the scene is on the server", sceneId);
ok((await api(O, "POST", `/api/scenes/${sceneId}/members`, { email: EDITOR, role: "write" })).status === 200, "owner adds the editor (Can edit)");
ok((await api(O, "PATCH", `/api/scenes/${sceneId}/sharing`, { linkAccess: "read" })).status === 200, "anyone with the link can view");
ok(await live(O), "owner: live");
const LINK = `/s/${sceneId}/${encodeURIComponent(NAME)}`;

const E = await person("editor", EDITOR);
await E.goto(`${BASE}${LINK}`, { waitUntil: "domcontentloaded" });
ok(await ready(E), "editor: opened the link");
ok(await live(E), "editor: live");
const L = await person("linked", LINKED);
await L.goto(`${BASE}${LINK}`, { waitUntil: "domcontentloaded" });
ok(await ready(L), "link viewer: opened the link");
ok(await live(L), "link viewer: live");

const [, ownerDomain] = OWNER.split("@");
const [, editorDomain] = EDITOR.split("@");
const [, linkedDomain] = LINKED.split("@");
ok(await until(O, (d) => [...window.__scenes.getApi().getAppState().collaborators.values()].some((c) => !c.isCurrentUser && c.username?.endsWith(` · ${d}`)), editorDomain, 100), "the owner sees the editor's account", await peopleIn(O));
ok((await peopleIn(O)).some((p) => p.username.endsWith(` · ${linkedDomain}`)), "the owner sees the link viewer's account", await peopleIn(O));
ok(await until(E, (d) => [...window.__scenes.getApi().getAppState().collaborators.values()].some((c) => !c.isCurrentUser && c.username?.endsWith(` · ${d}`)), ownerDomain, 100), "the editor (Can edit by its own entry) sees the owner's account", await peopleIn(E));
ok(await until(L, () => [...window.__scenes.getApi().getAppState().collaborators.values()].filter((c) => !c.isCurrentUser).length >= 2, undefined, 100), "the link viewer sees the others", await peopleIn(L));
ok((await peopleIn(L)).every((p) => !p.username.includes(" · ")), "…by name only (no accounts through the link)", await peopleIn(L));
ok((await peopleIn(O)).filter((p) => !p.username.includes(" · agent")).length === 2, "two accounts of one person are told apart", await peopleIn(O));

// 2. an agent works through the editor's tab
ok(await until(E, () => !!window.__agentCommand), "editor: the local agent path is there");
const edit = await E.evaluate((run) => window.__agentCommand({ type: "edit", requestId: `presence-${run}`, add: [{ type: "rectangle", id: "agentrect", x: 300, y: 250, width: 200, height: 100 }] }), RUN);
ok(edit?.ok === true, "the agent's edit through the editor's tab", edit?.error);
const working = (page) => until(page, () => [...window.__scenes.getApi().getAppState().collaborators.values()].some((c) => !c.isCurrentUser && / · agent working here$/.test(c.username ?? "") && String(c.avatarUrl).startsWith("data:image/svg+xml,")), undefined, 100);
ok(await working(O), "the owner sees the editor marked \"agent working here\" with the robot badge", await peopleIn(O));
ok((await peopleIn(O)).some((p) => p.username.endsWith(` · ${editorDomain} · agent working here`)), "…with the account", await peopleIn(O));
ok(await working(L), "the link viewer sees the marker too (name only)", await peopleIn(L));
ok((await peopleIn(L)).every((p) => !p.username.includes(editorDomain)), "…without the account", await peopleIn(L));
ok(await until(O, () => [...window.__scenes.getApi().getAppState().collaborators.entries()].some(([key, c]) => key.endsWith(":agent") && String(c.avatarUrl).startsWith("data:image/svg+xml,")), undefined, 50), "the agent itself shows with a robot picture");
await O.screenshot({ path: `${SHOTS}/owner-sees-agent-working-and-accounts.png` });
await L.screenshot({ path: `${SHOTS}/link-viewer-names-only.png` });
// the people list (the avatars' pill opens it: each with its picture and name)
for (const [page, file] of [[O, "owner-people-list.png"], [L, "link-viewer-people-list.png"]]) {
  const pill = await page.$(".UserList__pill");
  if (pill) {
    await pill.click(); // NOSONAR S9382: in order on purpose
    await until(page, () => !!document.querySelector(".UserList__collaborators"), undefined, 30); // NOSONAR S9382: in order on purpose
    await page.screenshot({ path: `${SHOTS}/${file}`, clip: { x: 650, y: 0, width: 650, height: 360 } }); // NOSONAR S9382: in order on purpose
    await page.keyboard.press("Escape"); // NOSONAR S9382: in order on purpose
  }
}

// 3. a stranger without access opens the link (the link switched off)
ok((await api(O, "PATCH", `/api/scenes/${sceneId}/sharing`, { linkAccess: "none" })).status === 200, "the link is switched off");
const S = await person("stranger", STRANGER);
const seen = [];

S.on("response", (res) => seen.push(`${res.status()} ${new URL(res.url()).pathname}`));
await S.goto(`${BASE}${LINK}`, { waitUntil: "domcontentloaded" });
const dialog = () => until(S, () => !!document.querySelector("[data-no-access]"), undefined, 150);
ok(await dialog(), "the stranger gets the no-access dialog");
const text = await S.evaluate(() => document.querySelector("[data-no-access]")?.innerText ?? "");
ok(text.includes(`You don't have access to “${NAME}”`), "it names the scene from the link", text);
ok(text.includes(`You're signed in as ${STRANGER}.`), "it says who is signed in", text);
ok(/Switch account/.test(text) && /Go to my scenes/.test(text), "it offers Switch account and Go to my scenes", text);
await sleep(1_500);
ok(new URL(S.url()).pathname === LINK, "the URL stays the link", S.url());
ok(!seen.some((line) => line.startsWith("200") && (line === `200 /api/scenes/${sceneId}` || line.endsWith(`/${sceneId}/public`))), "nothing of the scene was read", seen.filter((l) => l.includes(sceneId)));
ok(seen.some((line) => line === `404 /api/scenes/${sceneId}/members`), "the server answered 404 (no name)", seen.filter((l) => l.includes(sceneId)));
await S.screenshot({ path: `${SHOTS}/no-access-dialog.png` });
await S.reload({ waitUntil: "domcontentloaded" });
ok(await dialog(), "a reload shows the same");
ok(new URL(S.url()).pathname === LINK, "…at the same URL", S.url());
ok(await ready(S), "the editor underneath is ready (the router follows Back from then on)");
ok(new URL(S.url()).pathname === LINK && (await dialog()), "…and the link and the dialog stay", S.url());
await S.click("[data-no-access] .scenes-btn:not(.scenes-btn--primary)");
ok(await until(S, () => !document.querySelector("[data-no-access]") && !location.pathname.startsWith("/s/"), undefined, 50), "Go to my scenes leaves the link", S.url());
// (the router follows Back once the app has started: ready, and a moment for it to settle)
ok(await ready(S), "my scenes are open");
await sleep(1_000);
await S.evaluate(() => history.back());
ok(await dialog(), "Back brings the dialog again", S.url());
await S.click("[data-no-access] .scenes-btn--primary");
ok(await until(S, () => location.pathname.includes("/fake-google/") || location.pathname.startsWith("/auth/"), undefined, 50), "Switch account goes to the account choice", S.url());

// 4. signed out: the same link offers to sign in
const G = await person("guest", null);
await G.goto(`${BASE}${LINK}`, { waitUntil: "domcontentloaded" });
ok(await until(G, () => /Sign in with Google/.test(document.body.innerText) && /isn't public/.test(document.body.innerText), undefined, 150), "signed out: the link offers to sign in");
ok(new URL(G.url()).pathname === LINK, "…at the link's URL", G.url());
await G.screenshot({ path: `${SHOTS}/no-access-signed-out.png` });

ok(errors.length === 0, "no page errors", errors);
await browser.close();
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
