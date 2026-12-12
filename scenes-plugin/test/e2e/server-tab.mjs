// Server tabs e2e (specs/2026-12-12-server-tab-concept.md, "Tests"): a remote agent works on the
// account's own cloud scenes while the user has no Kurviq tab open, through the real app in a
// headless Chrome started by the real tabs service (online/tabs, in this process, so the test can
// look into its pages), the real server (hub, grants, sessions) and the real Worker.
//   0 setup: account A signs in (browser U1) and allows an agent (OAuth, U1's agent key); the agents
//     dialog lists it, switch off; the user closes Kurviq
//   1 switch off, no user tab: "not open" with the way (Kurviq → Agents)
//   2 the switch in the agents dialog (?dialog=agents)
//   3 parallel first calls start one server tab (cold start measured); app_status says so
//   4 list, read, edit (a second browser U2 of A sees "Agent (for …)" live), view (PNG compared
//     with U2's own render, a scene with emoji + CJK), upload an image and use it (the saved image
//     read from a fresh context), create, rename, delete (to the trash)
//   5 refused tools and arguments answer the policy text; web images refused before any fetch
//   6 a scene shared with A (owned by B) is not reachable
//   7 the server tab's cookie (kqs) in a normal browser opens no account / sharing / Drive / auth /
//     agents route, and is refused once the tab stopped
//   8 a user tab opens → the next request goes there; closed → the server tab again
//   9 idle stop (SERVER_TAB_IDLE_S on the server; IDLE_S here, skipped without)
//  10 switch off → the server tab stops, refused without a user tab; with one: only the user tab
//  11 the last sign-out of the account → the server tab is gone
//  12 sign out everywhere → the server tab is gone, the agent's token refused
//  13 "Sign out all agents" in a signed-out browser → the token refused, the server tab gone
//
// Stack (docs/server/RUNBOOK.md "Local development" + "Server tabs"): wrangler dev with the fake
// Google, SERVER_STATE on, CLOUD_SCENES on (KURVIQ_URL, default http://localhost:8790); the server app
// with SERVER_TAB=on, TABS_URL=http://127.0.0.1:<TABS_PORT>, TABS_SECRET (and SERVER_TAB_IDLE_S for
// step 9); `cd online/tabs && npm ci` once. This script starts the tabs service on TABS_PORT itself
// (no online/tabs/run-local.mjs at the same time).
//   KURVIQ_URL=… TABS_PORT=18953 TABS_SECRET=… [IDLE_S=30] [CHROME=…] node scenes-plugin/test/e2e/server-tab.mjs
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";

import { tabsConfig } from "../../../online/tabs/src/config.mjs";
import { launchChromium } from "../../../online/tabs/src/launch.mjs";
import { startTabs } from "../../../online/tabs/src/services.mjs";

const puppeteer = createRequire(import.meta.url)(new URL("../../../excalidraw/node_modules/puppeteer-core/cjs-entry-core.js", import.meta.url).pathname);

const BASE = process.env.KURVIQ_URL || "http://localhost:8790";
const CHROME =
  process.env.CHROME || "/Users/fabianwesner/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const IDLE_S = Number(process.env.IDLE_S) || 0;
const RUN = Date.now() % 100000;
const ACCOUNT = `servertab${RUN}@example.test`;
const OTHER = `owner${RUN}@example.test`;
const NAME = `Server board ${RUN}`;
const CREATED = `Made by the agent ${RUN}`;
const RENAMED = `Renamed by the agent ${RUN}`;
const SHARED = `Shared with A ${RUN}`;
const REDIRECT = "http://127.0.0.1:9/callback";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (cond, what, extra) => {
  // details only of failures (the passes would print tokens)
  const detail = cond || extra === undefined ? "" : " " + JSON.stringify(extra).slice(0, 400);
  console.log(`${cond ? "PASS" : "FAIL"} ${what}${detail}`);
  if (!cond) failed++;
};
const timings = {};

// ---- the tabs service, in this process (its Chromium launched here, so its pages can be looked at)
let tabsBrowser = null;
const tabs = await startTabs(tabsConfig({ ...process.env, PUBLIC_ORIGIN: BASE, CHROME, TABS_HOST: "127.0.0.1", TABS_PORT: process.env.TABS_PORT || "8091" }), {
  log: (line) => console.log(`  ${line}`),
  launch: async () => {
    tabsBrowser = await launchChromium({ executablePath: CHROME });
    return tabsBrowser;
  },
});
const health = async () => {
  const res = await fetch(`http://127.0.0.1:${tabs.port}/health`, { headers: { Authorization: `Bearer ${process.env.TABS_SECRET}` } });
  return res.json();
};
/** the server tab's page (the only one open in the tabs service), or null */
const serverTabPage = async () => {
  for (const context of tabsBrowser?.browserContexts() ?? []) {
    if (context === tabsBrowser.defaultBrowserContext()) continue;
    const [page] = await context.pages(); // NOSONAR S9382: a few contexts, in order
    if (page) return page;
  }
  return null;
};
for (let i = 0; i < 100 && !tabs.manager.browserUp(); i++) await sleep(100); // NOSONAR S9382: polling in order on purpose

// ---- the user's browsers
const browser = await puppeteer.launch({ executablePath: CHROME, headless: "new", defaultViewport: { width: 1300, height: 850 } });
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
/** polls an async check in node */
const poll = async (check, tries = 100, ms = 200) => {
  for (let i = 0; i < tries; i++) {
    const value = await check().catch(() => null); // NOSONAR S9382: polling in order on purpose
    if (value) return value;
    await sleep(ms); // NOSONAR S9382: polling in order on purpose
  }
  return null;
};
const ready = (page) => until(page, () => !!window.__scenes?.getApi() && !window.__scenes.getState().busy && localStorage.getItem("kurviq-own-space")?.startsWith("c:"));
const live = (page) => until(page, () => window.__cloudLive?.getView().status === "live");

const signIn = async (page, email) => {
  await page.goto(`${BASE}/auth/login?return=${encodeURIComponent("/")}`, { waitUntil: "domcontentloaded" });
  for (let i = 0; i < 3 && page.url().includes("/fake-google/oauth/authorize"); i++) {
    await page.goto(page.url().replace("/authorize", "/approve") + `&email=${encodeURIComponent(email)}`, { waitUntil: "domcontentloaded" }); // NOSONAR S9382: in order on purpose
    await sleep(500); // NOSONAR S9382: in order on purpose
  }
  await page.evaluate(() => fetch("/api/account/consent", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "2026-12-11" }) })).catch(() => {});
  await page.reload({ waitUntil: "domcontentloaded" });
};
const signOut = (page) => page.evaluate(() => fetch("/auth/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).then((r) => r.status));
/** a page of the context, at `path`, watched */
const open = async (context, tag, path = "/") => {
  const page = await context.newPage();
  watch(page, tag);
  await page.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded" });
  return page;
};
/** the session cookie of a context, for calls from node (the agents API, as the dialog's fetch would) */
const cookieOf = async (context) => {
  const blank = await context.newPage();
  try {
    return (await blank.cookies(BASE)).map((c) => `${c.name}=${c.value}`).join("; ");
  } finally {
    await blank.close();
  }
};
const rect = (id, x, y = 100) => ({
  id, type: "rectangle", x, y, width: 120, height: 80, angle: 0, strokeColor: "#1e1e1e", backgroundColor: "#a5d8ff", fillStyle: "solid", strokeWidth: 2,
  strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [], frameId: null, index: null, roundness: null, seed: 7, version: 1, versionNonce: 11,
  isDeleted: false, boundElements: null, updated: Date.now(), link: null, locked: false,
});
const agentsIn = (page) =>
  page.evaluate(() =>
    [...window.__scenes.getApi().getAppState().collaborators.entries()]
      .filter(([key]) => key.endsWith(":agent"))
      .map(([key, c]) => ({ key, username: c.username, selected: Object.keys(c.selectedElementIds ?? {}) })),
  );

// ---- the agent (OAuth + MCP through the Worker)
const call = async (method, path, { headers = {}, body } = {}) => {
  const res = await fetch(BASE + path, { method, headers, body, redirect: "manual" }); // NOSONAR S7044: the test's own server under test
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
};
const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
/** an agent allowed in `page` (its browser key, its sign-in): register, Allow (as the approval page does), the code */
const allowAgent = async (page, clientName) => {
  const registered = await call("POST", "/oauth/register", { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: clientName }) });
  const clientId = registered.json?.client_id;
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const approved = await page.evaluate(
    async (body) => (await fetch("/oauth/approve", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json(),
    { client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, state: "s1", key: await page.evaluate(() => localStorage.getItem("kurviq-agent-key")) },
  );
  const code = approved?.redirect ? new URL(approved.redirect).searchParams.get("code") : null;
  const form = (params) => ({ headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString() });
  const tokens = await call("POST", "/oauth/token", form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier }));
  return { clientId, code, access: tokens.json?.access_token, refresh: tokens.json?.refresh_token, tokens };
};
let rpcId = 0;
const mcp = (token, method, params = {}) =>
  call("POST", "/mcp", {
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
const textOf = (res) => res.json?.result?.content?.filter((part) => part.type === "text").map((part) => part.text).join("\n") ?? res.text ?? "";
const imageOf = (res) => res.json?.result?.content?.find((part) => part.type === "image")?.data ?? null;
const STARTING = /opening your scenes, try again/;
/** a tool call; "Kurviq's server is opening your scenes" is retried as an agent would (up to ~40 s) */
const tool = async (token, name, args = {}) => {
  let res;
  for (let i = 0; i < 20; i++) {
    res = await mcp(token, "tools/call", { name, arguments: args }); // NOSONAR S9382: retried in order on purpose
    if (!STARTING.test(textOf(res))) break;
    await sleep(2000); // NOSONAR S9382: retried in order on purpose
  }
  return { res, text: textOf(res), image: imageOf(res), error: !!res.json?.result?.isError, status: res.status };
};
const revisionOf = (text) => /"revision":\s*"([^"]+)"/.exec(text)?.[1] ?? null;

/** two PNGs (base64) compared in a page: the share of pixels that differ by more than 48 in a channel */
const pngDiff = (page, a, b) =>
  page.evaluate(
    async ([a, b]) => {
      const load = async (data) => createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
      const [x, y] = [await load(a), await load(b)];
      if (Math.abs(x.width - y.width) > 2 || Math.abs(x.height - y.height) > 2) return { size: [x.width, x.height, y.width, y.height], share: 1 };
      const w = Math.min(x.width, y.width);
      const h = Math.min(x.height, y.height);
      const pixels = (bitmap) => {
        const canvas = new OffscreenCanvas(w, h);
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(bitmap, 0, 0);
        return ctx.getImageData(0, 0, w, h).data;
      };
      const [p, q] = [pixels(x), pixels(y)];
      let differ = 0;
      let ink = 0;
      for (let i = 0; i < p.length; i += 4) {
        const d = Math.max(Math.abs(p[i] - q[i]), Math.abs(p[i + 1] - q[i + 1]), Math.abs(p[i + 2] - q[i + 2]));
        if (d > 48) differ++;
        if (p[i] + p[i + 1] + p[i + 2] < 600) ink++;
      }
      return { size: [w, h], share: differ / (w * h), ink: ink / (w * h) };
    },
    [a, b],
  );

// ======================================================================================
// 0. setup
const ctxU1 = await browser.createIncognitoBrowserContext();
const ctxU2 = await browser.createIncognitoBrowserContext();
const ctxB = await browser.createIncognitoBrowserContext();
let U1 = await open(ctxU1, "U1");
await signIn(U1, ACCOUNT);
ok(await ready(U1), "A signed in (U1): in the cloud space");
await U1.evaluate(() => {
  if (!localStorage.getItem("kurviq-agent-key")) {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    localStorage.setItem("kurviq-agent-key", btoa(String.fromCodePoint(...bytes)).replaceAll("+", "-").replaceAll("/", "_"));
  }
});
await U1.reload({ waitUntil: "domcontentloaded" });
ok(await ready(U1), "U1 has an agent key");
const KEY1 = await U1.evaluate(() => localStorage.getItem("kurviq-agent-key"));
// the scene: shapes, and text with emoji and CJK
await U1.evaluate((name) => window.__scenes.create(name), NAME);
await U1.evaluate(() => {
  const api = window.__scenes.getApi();
  api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted()], captureUpdate: "IMMEDIATELY" });
});
await U1.evaluate(
  ([r1, r2]) => {
    const api = window.__scenes.getApi();
    api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), r1, r2], captureUpdate: "IMMEDIATELY" });
  },
  [rect("r1", 100), rect("r2", 400, 250)],
);
await U1.evaluate(() => window.__scenes.save());
const sceneId = await poll(() => U1.evaluate(async (name) => (await (await fetch("/api/scenes")).json()).scenes.find((s) => s.name === name)?.id, NAME));
ok(!!sceneId, "the cloud scene exists", sceneId);

const agent = await allowAgent(U1, `Server tab e2e ${RUN}`);
ok(!!agent.access && !!agent.refresh, "an agent is allowed by U1 (signed in)", agent.tokens.status);
const listAgents = async (context) => call("GET", "/api/agents", { headers: { Cookie: await cookieOf(context), Origin: BASE } });
const listed = await listAgents(ctxU1);
const grant = listed.json?.agents?.find((a) => a.name === `Server tab e2e ${RUN}`);
ok(listed.status === 200 && !!grant && grant.withoutTab === false && grant.canWithoutTab === true && grant.legacy === false, "GET /api/agents lists it: switch off, may be switched on", listed.json);
ok(listed.json?.serverTab === "on" && listed.json?.allowed === true, "the server allows server tabs for the account", { serverTab: listed.json?.serverTab, allowed: listed.json?.allowed });
await U1.close();

// 1. switch off, no user tab
await sleep(300);
const off = await tool(agent.access, "list_scenes");
ok(off.error && /not open|could not reach/.test(off.text) && /Kurviq → Agents/.test(off.text), "switch off, no tab open: refused, with the way (Kurviq → Agents)", off.text.slice(0, 300));
ok((await health()).tabs === 0, "no server tab was started");

// 2. the switch in the agents dialog
U1 = await open(ctxU1, "U1", "/?dialog=agents");
ok(await until(U1, (id) => !!document.querySelector(`[data-agent="${id}"] [data-agent-without-tab]`), grant?.id, 150), "the agents dialog (?dialog=agents) shows the agent", await U1.url());
await U1.click(`[data-agent="${grant?.id}"] [data-agent-without-tab]`).catch((error) => console.log(`  click: ${error.message}`));
ok(await until(U1, (id) => document.querySelector(`[data-agent="${id}"] [data-agent-without-tab]`)?.checked === true, grant?.id, 100), "the switch is on in the dialog");
const afterSwitch = (await listAgents(ctxU1)).json?.agents?.find((a) => a.id === grant?.id);
ok(afterSwitch?.withoutTab === true, "and on the server", afterSwitch);
await U1.close();
await sleep(500);

// 3. parallel first calls: one server tab
const startedAt = Date.now();
const firsts = await Promise.all([1, 2, 3].map(() => mcp(agent.access, "tools/call", { name: "app_status", arguments: {} })));
const firstTexts = firsts.map(textOf);
ok(firsts.every((res) => res.status === 200), "parallel first calls: all answered (no 5xx)", firsts.map((r) => r.status));
const healthAfter = await health();
ok(healthAfter.tabs === 1, "parallel first calls started one server tab", healthAfter);
const status = await poll(async () => {
  const res = await tool(agent.access, "app_status");
  return /"connected": ?true/.test(res.text) ? res : null;
}, 60, 500);
timings.coldStartMs = Date.now() - startedAt;
ok(!!status && /"serverTab": ?true/.test(status.text) && /you work on Kurviq's server/.test(status.text), "app_status: served by the server tab, with the note", status?.text.slice(0, 500));
console.log(`  cold start: ${timings.coldStartMs} ms; first answers: ${firstTexts.map((t) => JSON.stringify(String(t).slice(0, 60))).join(" | ")}`);
ok((await health()).tabs === 1, "still one server tab");
const tabPage = await serverTabPage();
ok(!!tabPage && (await tabPage.url()).endsWith("/?server-tab=1"), "the tabs service shows the app in server-tab mode", tabPage && (await tabPage.url()));

// 4. the second browser of A watches the scene
const U2 = await open(ctxU2, "U2");
await signIn(U2, ACCOUNT);
ok(await ready(U2), "A's second browser (U2) signed in");
await U2.goto(`${BASE}/${encodeURIComponent(NAME)}`, { waitUntil: "domcontentloaded" });
ok(await ready(U2), "U2 opened the scene");
ok(await live(U2), "U2 is live in the scene's room");
ok(await until(U2, () => window.__scenes.getApi().getSceneElements().some((el) => el.id === "r2")), "U2 shows the scene");

const list = await tool(agent.access, "list_scenes");
ok(!list.error && list.text.includes(NAME), "list_scenes: the account's scene", list.text.slice(0, 300));
const read = await tool(agent.access, "read_scene", { name: NAME });
const rev1 = revisionOf(read.text);
ok(!read.error && /"r2"/.test(read.text) && !!rev1, "read_scene: its elements and revision", read.text.slice(0, 300));
const textEl = { type: "text", id: "t-intl", x: 100, y: 420, text: "Hello 👋 你好世界 こんにちは 🎉", fontSize: 28 };
const edit = await tool(agent.access, "edit_scene", { name: NAME, basedOn: rev1, add: JSON.stringify([{ type: "rectangle", id: "agent1", x: 700, y: 100, width: 200, height: 120, backgroundColor: "#ffc9c9", fillStyle: "solid" }, textEl]) });
ok(!edit.error && /agent1/.test(edit.text), "edit_scene: applied", edit.text.slice(0, 400));
ok(!!edit.image, "edit_scene returns a picture of the change");
ok(await until(U2, () => window.__scenes.getApi().getSceneElements().some((el) => el.id === "agent1")), "U2 shows the agent's element live");
ok(
  await until(U2, () => [...window.__scenes.getApi().getAppState().collaborators.entries()].some(([key, c]) => key.endsWith(":agent") && /^Agent \(for .+\)$/.test(c.username ?? "")), undefined, 50),
  "U2 shows \"Agent (for …)\"",
  await agentsIn(U2),
);
const agentVersion = await U2.evaluate(async (id) => (await (await fetch(`/api/scenes/${id}/agent-version`)).json()).version, sceneId);
ok(!!agentVersion?.version, "the server stored the edit as the agent's", agentVersion);

// view: the server tab's picture against U2's own render
const view = await tool(agent.access, "view_scene", { name: NAME });
ok(!view.error && !!view.image, "view_scene: a PNG from the server tab", view.text.slice(0, 200));
await sleep(500);
const own = await U2.evaluate((name) => window.__agentCommand({ type: "render", sceneName: name }), NAME);
ok(!!own?.result?.png, "U2 renders the same scene itself", own?.error);
if (view.image && own?.result?.png) {
  const diff = await pngDiff(U2, view.image, own.result.png);
  timings.renderDiff = diff;
  ok(diff.share < 0.02 && diff.ink > 0.01, "the server tab's picture matches the user tab's (< 2 % of pixels differ)", diff);
}
// (a focused picture: elementIds; found here: every focused render came out "Nothing is drawn", render.ts includeStroke)
const textView = await tool(agent.access, "view_scene", { name: NAME, elementIds: ["t-intl"] });
const ownText = await U2.evaluate((name) => window.__agentCommand({ type: "render", sceneName: name, elementIds: ["t-intl"] }), NAME);
if (textView.image && ownText?.result?.png) {
  const diff = await pngDiff(U2, textView.image, ownText.result.png);
  timings.textDiff = diff;
  ok(diff.share < 0.03 && diff.ink > 0.005, "emoji + CJK text: the same picture (< 3 %)", diff);
  const regionView = await tool(agent.access, "view_scene", { name: NAME, region: { x: 80, y: 400, width: 480, height: 80 } });
  ok(!regionView.error && !!regionView.image, "view_scene of a region", regionView.text.slice(0, 200));
} else {
  ok(false, "emoji + CJK text rendered on both sides", { server: textView.text.slice(0, 200), user: ownText?.error });
}

// upload an image and use it
const readMe = await tool(agent.access, "read_me");
const uploadUrl = /(https?:\/\/[^\s"'`)]+\/mcp\/upload\/[^\s"'`)]+)/.exec(readMe.text)?.[1];
ok(!!uploadUrl, "read_me names the upload address", readMe.text.slice(0, 100));
const png = await U2.evaluate(() => {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 48;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#2f9e44";
  ctx.fillRect(0, 0, 64, 48);
  ctx.fillStyle = "#fff";
  ctx.fillRect(16, 12, 32, 24);
  return canvas.toDataURL("image/png").split(",")[1];
});
const uploaded = await call("POST", new URL(uploadUrl).pathname, { headers: { "Content-Type": "image/png" }, body: Buffer.from(png, "base64") });
ok(uploaded.status === 200 && /^[0-9a-f]{40}$/.test(uploaded.json?.fileId ?? ""), "an image upload reaches the server tab", uploaded.json ?? uploaded.text.slice(0, 200));
const fileId = uploaded.json?.fileId;
const read2 = await tool(agent.access, "read_scene", { name: NAME });
const useImage = await tool(agent.access, "edit_scene", { name: NAME, basedOn: revisionOf(read2.text), add: JSON.stringify([{ type: "image", id: "img1", x: 100, y: 550, width: 128, fileId }]) });
ok(!useImage.error && /img1/.test(useImage.text), "edit_scene uses the uploaded image", useImage.text.slice(0, 300));
const ctxFresh = await browser.createIncognitoBrowserContext();
const fresh = await open(ctxFresh, "fresh");
await signIn(fresh, ACCOUNT);
ok(await ready(fresh), "a fresh browser of A signed in");
const stored = await fresh.evaluate(
  async ([id, fileId]) => {
    const scene = await (await fetch(`/api/scenes/${id}`)).json();
    const image = scene.elements?.find((el) => el.id === "img1");
    const file = await fetch(`/api/scenes/${id}/files/${fileId}`);
    return { image: !!image && image.fileId === fileId, status: file.status, type: file.headers.get("content-type"), size: (await file.arrayBuffer()).byteLength };
  },
  [sceneId, fileId],
);
ok(stored.image && stored.status === 200 && stored.type === "image/png" && stored.size > 50, "the saved image is there for a fresh browser (element and file)", stored);
const sized = await call("POST", new URL(uploadUrl).pathname, { headers: { "Content-Type": "image/png" }, body: Buffer.concat([Buffer.from(png, "base64"), Buffer.alloc(6 * 1024 * 1024)]) });
ok(sized.status === 413, "an image larger than the cloud keeps (5 MiB): refused at upload", sized.status);

// create, rename, delete
const created = await tool(agent.access, "save_scene", { name: CREATED, elements: JSON.stringify([{ type: "rectangle", id: "n1", x: 0, y: 0, width: 100, height: 60 }]) });
ok(!created.error, "save_scene: a new scene", created.text.slice(0, 300));
const ownList = async () => fresh.evaluate(async () => (await (await fetch("/api/scenes")).json()).scenes.map((s) => s.name));
ok((await ownList()).includes(CREATED), "it is the account's cloud scene");
const renamed = await tool(agent.access, "rename_scene", { name: CREATED, newName: RENAMED });
ok(!renamed.error, "rename_scene", renamed.text.slice(0, 300));
ok(await poll(async () => (await ownList()).includes(RENAMED) && !(await ownList()).includes(CREATED)), "renamed on the server");
const deleted = await tool(agent.access, "delete_scene", { name: RENAMED });
ok(!deleted.error, "delete_scene", deleted.text.slice(0, 300));
ok(await poll(async () => !(await ownList()).includes(RENAMED)), "gone from the list");
const trash = await fresh.evaluate(async () => (await (await fetch("/api/scenes?trash=1")).json()).scenes?.map((s) => s.name) ?? []);
ok(trash.includes(RENAMED), "in the trash (not deleted for good)", trash);

// 5. refused tools and arguments
const refusals = [
  ["open_scene", { name: NAME }, /open_scene doesn't work while you work on Kurviq's server/],
  ["save_scene", { name: NAME, elements: "[]", replace: true }, /replace: true doesn't work/],
  ["save_scene", { name: `${CREATED} x`, elements: "[]", open: true }, /open: true doesn't work/],
  ["clone_scene", { name: NAME, newName: `${NAME} copy`, open: true }, /open: true doesn't work/],
  ["view_scene", {}, /view_scene needs a scene name/],
  ["short_link", { name: NAME }, /short_link doesn't work/],
  ["set_local_only", { name: NAME, localOnly: true }, /set_local_only doesn't work/],
  ["get_conflict", { name: NAME }, /get_conflict doesn't work/],
  ["save_scene", { name: `${CREATED} local`, elements: "[]", local: true }, /local-only scene doesn't work/],
];
for (const [name, args, expected] of refusals) {
  const refused = await tool(agent.access, name, args); // NOSONAR S9382: in order on purpose
  ok(refused.error && expected.test(refused.text), `${typeof name === "string" ? name : "?"}${Object.keys(args).length ? " " + JSON.stringify(args).slice(0, 60) : ""}: the policy text`, refused.text.slice(0, 200));
}
const webImage = await tool(agent.access, "edit_scene", { name: NAME, add: JSON.stringify([{ type: "image", id: "web1", x: 0, y: 0, width: 50, src: "http://127.0.0.1:9/x.png" }]) });
ok(webImage.error && /Images from web addresses are not fetched/.test(webImage.text), "a web image is refused before anything is fetched", webImage.text.slice(0, 200));
ok((await tool(agent.access, "list_scenes")).text.includes(NAME), "the server tab still works after the refusals");

// 6. a scene shared with A (owned by B) is not reachable
const B = await open(ctxB, "B");
await signIn(B, OTHER);
ok(await ready(B), "B signed in");
await B.evaluate((name) => window.__scenes.create(name), SHARED);
await B.evaluate((el) => {
  const api = window.__scenes.getApi();
  api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), el], captureUpdate: "IMMEDIATELY" });
}, rect("b1", 50));
await B.evaluate(() => window.__scenes.save());
const sharedId = await poll(() => B.evaluate(async (name) => (await (await fetch("/api/scenes")).json()).scenes.find((s) => s.name === name)?.id, SHARED));
const shareRes = await B.evaluate(
  async ([id, email]) => (await fetch(`/api/scenes/${id}/members`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, role: "write" }) })).status,
  [sharedId, ACCOUNT],
);
ok(shareRes === 200, "B shares a scene with A (can edit)", shareRes);
const seenByA = await poll(() => fresh.evaluate(async (name) => (await (await fetch("/api/scenes")).json()).scenes.some((s) => s.name === name), SHARED), 30);
ok(!!seenByA, "A's own browser lists the shared scene");
const sharedList = await tool(agent.access, "list_scenes");
ok(!sharedList.text.includes(SHARED), "the server tab's list_scenes doesn't have it", sharedList.text.slice(0, 300));
const sharedRead = await tool(agent.access, "read_scene", { name: SHARED });
ok(sharedRead.error && !/"b1"/.test(sharedRead.text), "read_scene of the shared scene: not reachable", sharedRead.text.slice(0, 200));
const sharedEdit = await tool(agent.access, "edit_scene", { name: SHARED, add: JSON.stringify([{ type: "rectangle", id: "x1", x: 0, y: 0, width: 10, height: 10 }]) });
ok(sharedEdit.error, "edit_scene of the shared scene: refused", sharedEdit.text.slice(0, 200));

// 7. the server tab's cookie in a normal browser
const tabCookies = (await (await serverTabPage())?.cookies(BASE)) ?? [];
const kqs = tabCookies.find((c) => c.name === "kqs");
ok(!!kqs && kqs.httpOnly && !tabCookies.some((c) => c.name === "kq"), "the server tab has its own cookie kqs (httpOnly), no kq", tabCookies.map((c) => c.name));
const ctxStolen = await browser.createIncognitoBrowserContext();
const stolen = await ctxStolen.newPage();
await stolen.setCookie({ name: "kqs", value: kqs?.value ?? "x", url: `${BASE}/`, httpOnly: true, sameSite: "Lax" });
await stolen.goto(`${BASE}/about`, { waitUntil: "domcontentloaded" });
const probes = await stolen.evaluate(
  async ([id, sharedId]) => {
    const json = { "Content-Type": "application/json" };
    const tries = {
      me: ["GET", "/api/scenes/me"],
      account: ["GET", "/api/account"],
      export: ["GET", "/api/account/export"],
      consent: ["PUT", "/api/account/consent", { version: "2026-12-11" }],
      members: ["POST", `/api/scenes/${id}/members`, { email: "x@example.test", role: "write" }],
      membersList: ["GET", `/api/scenes/${id}/members`],
      sharing: ["PATCH", `/api/scenes/${id}/sharing`, { linkAccess: "read" }],
      shortLink: ["PUT", `/api/scenes/${id}/short-link`, { name: "stolen-link" }],
      driveBackup: ["GET", "/api/drive/backup"],
      import: ["POST", "/api/scenes/import", { fileId: "x" }],
      trash: ["GET", "/api/scenes?trash=1"],
      forever: ["DELETE", `/api/scenes/${id}?forever=1`],
      restore: ["PATCH", `/api/scenes/${id}?base=1`, { trashed: false }],
      sharedRead: ["GET", `/api/scenes/${sharedId}`],
      agents: ["GET", "/api/agents"],
      authToken: ["POST", "/auth/token", {}],
      logoutAll: ["POST", "/auth/logout-all", {}],
      relay: ["POST", `/relay/${"a".repeat(33)}/ticket`, {}],
    };
    const out = {};
    for (const [key, [method, path, body]] of Object.entries(tries)) {
      const res = await fetch(path, { method, headers: body ? json : {}, body: body ? JSON.stringify(body) : undefined }); // NOSONAR S9382: one try at a time on purpose, so a wrongly allowed one (forever, logout-all) cannot change the answers of the others
      out[key] = { status: res.status, body: (await res.text()).slice(0, 400) }; // NOSONAR S9382: the answer of this try is read before the next one starts
    }
    const consent = await (await fetch(`/mcp/oauth/authorize?response_type=code&client_id=x&redirect_uri=x&code_challenge=x&code_challenge_method=S256`)).text();
    out.consentNamesAccount = consent.includes("@example.test");
    return out;
  },
  [sceneId, sharedId],
);
ok(probes.me.status === 200 && /"serverTab":true/.test(probes.me.body), "kqs in a normal browser: /api/scenes/me answers as the server tab (it is its credential)", probes.me);
const refusedKeys = ["account", "export", "consent", "members", "membersList", "sharing", "shortLink", "driveBackup", "import", "trash", "forever", "restore", "agents"];
for (const key of refusedKeys) {
  ok(probes[key].status === 403 || probes[key].status === 401, `kqs: ${key} refused`, probes[key]);
}
ok(probes.sharedRead.status === 404 || probes.sharedRead.status === 403, "kqs: a scene shared with the account is not readable", probes.sharedRead);
ok(!/"token"/.test(probes.authToken.body) && probes.authToken.status !== 500, "kqs: /auth/token gives no token (signed out)", probes.authToken);
ok(probes.logoutAll.status >= 400, "kqs: sign out everywhere refused", probes.logoutAll);
ok(probes.relay.status >= 400, "kqs: Drive relay refused", probes.relay);
ok(!probes.consentNamesAccount, "kqs: the approval page doesn't know the account");
const socket = await stolen.evaluate(
  (id) =>
    new Promise((resolve) => {
      const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/scenes/${id}/live`);
      ws.onopen = () => {
        ws.close();
        resolve("opened");
      };
      ws.onerror = () => resolve("refused");
      setTimeout(() => resolve("timeout"), 5000);
    }),
  sceneId,
);
ok(socket !== "opened", "kqs: no room socket", socket);

// 8. a user tab opens: the next request goes there; closed: the server tab again
U1 = await open(ctxU1, "U1");
ok(await ready(U1), "U1 opens Kurviq again (the agent's browser)");
let lastStatus = "";
const toUser = await poll(async () => {
  const res = await tool(agent.access, "app_status");
  lastStatus = res.text;
  return /"connected": ?true/.test(res.text) && !/"serverTab": ?true/.test(res.text) ? res : null;
}, 40, 500);
ok(!!toUser, "with U1 open, the next request goes to the user tab", lastStatus.slice(0, 600));
await U1.evaluate(() => window.__scenes.create("User tab scene"));
const userList = await tool(agent.access, "list_scenes");
ok(!userList.error && userList.text.includes(NAME), "list_scenes through the user tab", userList.text.slice(0, 200));
await U1.close();
const backToServer = await poll(async () => {
  const res = await tool(agent.access, "app_status");
  return /"serverTab": ?true/.test(res.text) ? res : null;
}, 40, 500);
ok(!!backToServer, "U1 closed: the server tab serves again", backToServer?.text.slice(0, 200));

// 9. idle stop
if (IDLE_S) {
  const idleSince = Date.now();
  const stopped = await poll(async () => (await health()).tabs === 0, Math.ceil((IDLE_S * 2 + 40) * 2), 500);
  ok(!!stopped, `idle: the server tab stopped (SERVER_TAB_IDLE_S ${IDLE_S})`, { afterMs: Date.now() - idleSince });
  const stoppedMe = await stolen.evaluate(async () => (await fetch("/api/scenes/me")).json());
  ok(!stoppedMe.serverTab, "its cookie is refused once it stopped", stoppedMe);
  const restarted = await tool(agent.access, "list_scenes");
  ok(!restarted.error && restarted.text.includes(NAME), "the next call starts it again", restarted.text.slice(0, 200));
} else {
  console.log("  (IDLE_S not set: idle stop not checked)");
}

// 10. switch off
const patch = (context, id, withoutTab) => cookieOf(context).then((cookie) => call("PATCH", `/api/agents/${id}`, { headers: { Cookie: cookie, Origin: BASE, "Content-Type": "application/json" }, body: JSON.stringify({ withoutTab }) }));
const switchedOff = await patch(ctxU2, grant?.id, false);
ok(switchedOff.status === 200 && switchedOff.json?.withoutTab === false, "the switch off (from another browser of A)", switchedOff.json);
ok(!!(await poll(async () => (await health()).tabs === 0, 50)), "the server tab stops at once");
const offNoTab = await tool(agent.access, "list_scenes");
ok(offNoTab.error && /not open|could not reach/.test(offNoTab.text) && /Kurviq → Agents/.test(offNoTab.text), "switch off, no user tab: refused", offNoTab.text.slice(0, 200));
U1 = await open(ctxU1, "U1");
ok(await ready(U1), "U1 open");
const offWithTab = await poll(async () => {
  const res = await tool(agent.access, "app_status");
  return /"connected": ?true/.test(res.text) ? res : null;
}, 40, 500);
ok(!!offWithTab && !/"serverTab": ?true/.test(offWithTab.text), "switch off, user tab open: only the user tab serves", offWithTab?.text.slice(0, 200));
ok((await health()).tabs === 0, "no server tab started meanwhile");
await U1.close();
await sleep(300);
ok((await tool(agent.access, "list_scenes")).error, "U1 closed again: refused");
const backOn = await patch(ctxU2, grant?.id, true);
ok(backOn.json?.withoutTab === true, "the switch on again");

// 11. the last sign-out of the account ends the server tab
const working = await tool(agent.access, "list_scenes");
ok(!working.error && (await health()).tabs === 1, "server tab running again", working.text.slice(0, 100));
// A's sessions: U1, U2, fresh
const u1Page = await open(ctxU1, "U1", "/about");
for (const [page, tag] of [[u1Page, "U1"], [fresh, "fresh"]]) {
  ok((await signOut(page)) === 200, `${tag} signs out`); // NOSONAR S9382: in order on purpose
}
await sleep(1500);
ok((await health()).tabs === 1, "another browser of A is still signed in: the server tab stays");
ok((await signOut(U2)) === 200, "U2 signs out: the account's last sign-in");
ok(!!(await poll(async () => (await health()).tabs === 0, 50)), "the last sign-out: the server tab is gone");
const lastOut = await tool(agent.access, "list_scenes");
ok(lastOut.error, "the agent is refused (no live sign-in)", lastOut.text.slice(0, 200));

// 12. sign out everywhere
await signIn(U2, ACCOUNT);
ok(await ready(U2), "U2 signs in again");
const again = await tool(agent.access, "list_scenes");
ok(!again.error && (await health()).tabs === 1, "the server tab works again", again.text.slice(0, 150));
const everywhere = await U2.evaluate(() => fetch("/auth/logout-all", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).then((r) => r.status));
ok(everywhere === 200, "sign out everywhere");
ok(!!(await poll(async () => (await health()).tabs === 0, 50)), "sign out everywhere: the server tab is gone");
const afterAll = await mcp(agent.access, "tools/call", { name: "list_scenes", arguments: {} });
ok(afterAll.status === 401, "and the agent's token is refused", afterAll.status);

// 13. "Sign out all agents" in a signed-out browser
await signIn(U2, ACCOUNT);
ok(await ready(U2), "U2 signed in (keeps the account live)");
const u1 = u1Page;
await signIn(u1, ACCOUNT);
ok(await ready(u1), "U1 signed in again");
const agent3 = await allowAgent(u1, `Server tab e2e third ${RUN}`);
const grant3 = (await listAgents(ctxU1)).json?.agents?.find((a) => a.name === `Server tab e2e third ${RUN}`);
ok(!!agent3.access && !!grant3, "a new agent allowed in U1");
ok((await patch(ctxU1, grant3?.id, true)).json?.withoutTab === true, "may work without an open tab");
ok((await signOut(u1)) === 200, "U1 signs out");
await u1.close();
const third = await tool(agent3.access, "list_scenes");
ok(!third.error && (await health()).tabs === 1, "the third agent works on the server tab", third.text.slice(0, 150));
const signedOutPage = await open(ctxU1, "U1", "/?dialog=mcp");
ok(await until(signedOutPage, () => !!document.querySelector("[data-agents-sign-out-all]"), undefined, 150), "U1, signed out: the MCP dialog offers \"Sign out all agents\"");
await signedOutPage.click("[data-agents-sign-out-all]").catch((error) => console.log(`  click: ${error.message}`));
ok(await until(signedOutPage, () => !!document.querySelector("[data-agents-cut]"), undefined, 100), "done (the server confirmed)");
ok((await signedOutPage.evaluate(() => localStorage.getItem("kurviq-agent-key"))) !== KEY1, "U1 has a new agent key");
const cut = await mcp(agent3.access, "tools/call", { name: "list_scenes", arguments: {} });
ok(cut.status === 401, "the agent's token is refused", cut.status);
const cutRefresh = await call("POST", "/oauth/token", { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: agent3.refresh, client_id: agent3.clientId }).toString() });
ok(cutRefresh.status === 400, "and its refresh token", cutRefresh.json);
ok(!!(await poll(async () => (await health()).tabs === 0, 50)), "the server tab is gone");

ok(errors.length === 0, "no page errors", errors);
console.log(`timings ${JSON.stringify(timings)}`);
await browser.close();
await tabs.close();
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
