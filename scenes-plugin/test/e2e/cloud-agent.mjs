// Cloud scenes e2e: agents in a live cloud scene, and short_link on cloud scenes.
//   1 one account in two browsers (two contexts = two devices) on one cloud scene, both live;
//   2 an agent edits the scene through A's tab (the local agent path, window.__agentCommand
//     "edit", as the MCP sends it): B sees the agent as a collaborator of its own
//     ("Agent (for …)"), with a cursor and the changed element highlighted, and the glow's tag;
//     A doesn't show its own agent as someone else; the server stored the edit as an agent's
//     (agent-version); its picture is an inline robot; A's own avatar in B reads "<name> · <account>
//     · agent working here" with the robot badge; about 30 s later the agent is gone from B (its
//     highlight after a few seconds); a user's edit shows no agent;
//   2b edit_scene by name ("scene-edit", as the remote MCP sends it) of the scene open and live in
//     A: the live way too (B sees the agent of A's connection, the result's version is the room's
//     seq the server stored as the agent's);
//   2c edit_scene by name of a scene not open in A (A has another one open): the REST save, and
//     the room still shows the agent to B (named after the account, "api-<user>:agent");
//   3 short_link on the cloud scene (window.__agentCommand "short-link"): a short name is
//     claimed, the links are the cloud scene's; while the scene is private, /pub/<name> names
//     nothing to a stranger and the public snapshot is refused; another account can neither read
//     nor change its short link; generalAccess "reader" opens it (title, snapshot); a taken name
//     is refused; shortName null frees it.
// Real Worker (CLOUD_SCENES on, CLOUD_ORIGIN = a local server) + fake Google, either SERVER_STATE:
// KURVIQ_URL (default http://localhost:8790), CHROME. Usage: node cloud-agent.mjs
import { createRequire } from "node:module";
const puppeteer = createRequire(import.meta.url)(new URL("../../../excalidraw/node_modules/puppeteer-core/cjs-entry-core.js", import.meta.url).pathname);

const BASE = process.env.KURVIQ_URL || "http://localhost:8790";
const RUN = Date.now() % 100000;
const ACCOUNT = `agent${RUN}@example.test`;
const STRANGER = `stranger${RUN}@example.test`;
const NAME = `Agent board ${RUN}`;
const SHORT = `agent-board-${RUN}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** polls (× 100 ms) until an agent is gone: it shows 30 s after its last change (livePresence.ts AGENT_PRESENCE_MS) */
const AGONE = 400;
/** screenshots of the new states go here (SHOTS; default: the scratch folder) */
const SHOTS = process.env.SHOTS || "/tmp";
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
const ready = (page) => until(page, () => !!window.__scenes?.getApi() && !window.__scenes.getState().busy && localStorage.getItem("kurviq-own-space")?.startsWith("c:"));
const live = (page) => until(page, () => window.__cloudLive?.getView().status === "live");

const signIn = async (page, email) => {
  await page.goto(`${BASE}/auth/login?return=${encodeURIComponent("/")}`, { waitUntil: "domcontentloaded" });
  for (let i = 0; i < 3 && page.url().includes("/fake-google/oauth/authorize"); i++) {
    await page.goto(page.url().replace("/authorize", "/approve") + `&email=${encodeURIComponent(email)}`, { waitUntil: "domcontentloaded" }); // NOSONAR S9382: in order on purpose
    await sleep(500); // NOSONAR S9382: in order on purpose
  }
  // an account moves into Kurviq cloud only once it agreed to the cloud's privacy terms (the launch banner, D50): agreed here directly
  await page.evaluate(() => fetch("/api/account/consent", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: "2026-12-11" }) })).catch(() => {});
  await page.reload({ waitUntil: "domcontentloaded" });
};

const rect = (id, x, y = 100) => ({
  id, type: "rectangle", x, y, width: 60, height: 40, angle: 0,
  strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
  roughness: 1, opacity: 100, groupIds: [], frameId: null, index: null, roundness: null, seed: 1, version: 1,
  versionNonce: crypto.getRandomValues(new Uint32Array(1))[0] >>> 1, isDeleted: false, boundElements: null, updated: Date.now(), link: null, locked: false,
});
/** the user adds elements (an undoable action, as with the tools) */
const draw = (page, elements) =>
  page.evaluate((elements) => {
    const api = window.__scenes.getApi();
    api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), ...elements], captureUpdate: "IMMEDIATELY" });
  }, elements);
/** an agent's command through the tab, as the MCP sends it */
const agent = (page, command) => page.evaluate((c) => window.__agentCommand(c), command);
/** the tab's collaborators that are agents */
const agentsIn = (page) =>
  page.evaluate(() =>
    [...window.__scenes.getApi().getAppState().collaborators.entries()]
      .filter(([key]) => key.endsWith(":agent"))
      .map(([key, c]) => ({ key, username: c.username, avatarUrl: c.avatarUrl ?? null, pointer: c.pointer ?? null, selected: Object.keys(c.selectedElementIds ?? {}) })),
  );

// 1. two devices of one account, both live in one scene
const ctxA = await browser.createIncognitoBrowserContext();
const ctxB = await browser.createIncognitoBrowserContext();
const A = await ctxA.newPage();
const B = await ctxB.newPage();
watch(A, "A");
watch(B, "B");
for (const page of [A, B]) {
  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" }); // NOSONAR S9382: in order on purpose
  await signIn(page, ACCOUNT); // NOSONAR S9382: in order on purpose
  ok(await ready(page), "signed in: in the cloud space"); // NOSONAR S9382: in order on purpose
}
await A.evaluate((name) => window.__scenes.create(name), NAME);
await draw(A, [rect("start", 100)]);
await A.evaluate(() => window.__scenes.save());
ok(await live(A), "A is live in the scene's room");
const sceneId = await A.evaluate(async (name) => (await (await fetch("/api/scenes")).json()).scenes.find((s) => s.name === name)?.id, NAME);
await B.goto(`${BASE}/${encodeURIComponent(NAME)}`, { waitUntil: "domcontentloaded" });
ok(await ready(B), "B opened the scene");
ok(await live(B), "B is live in the scene's room");
ok(await until(B, () => window.__scenes.getApi().getSceneElements().some((el) => el.id === "start")), "B shows A's drawing");
ok(await until(A, () => !!window.__agentCommand), "the local agent path is there");

// 2. an agent edits through A's tab
const editedAt = Date.now();
const edit = await agent(A, { type: "edit", requestId: `agent-${RUN}`, add: [{ type: "rectangle", id: "agent1", x: 400, y: 300, width: 200, height: 100 }] });
ok(edit?.ok === true, "the agent's edit is applied in A", edit?.error);
ok(await until(B, () => window.__scenes.getApi().getSceneElements().some((el) => el.id === "agent1")), "B shows the agent's element");
ok(await until(B, () => [...window.__scenes.getApi().getAppState().collaborators.keys()].some((key) => key.endsWith(":agent")), undefined, 50), "B shows the agent as a collaborator of its own");
const shown = (await agentsIn(B))[0];
ok(/^Agent \(for .+\)$/.test(shown?.username ?? ""), "named after the person it works for", shown?.username);
ok(!!shown?.pointer && Math.abs(shown.pointer.x - 500) < 2 && Math.abs(shown.pointer.y - 350) < 2, "its cursor is in the middle of what it changed", shown?.pointer);
ok(shown?.selected.includes("agent1"), "the element it changed is highlighted", shown?.selected);
ok(await until(B, () => /Agent \(for /.test(document.querySelector(".kq-agent-glow__tag")?.textContent ?? ""), undefined, 30), "B shows the agent glow with its name");
ok((await agentsIn(A)).length === 0, "A doesn't show its own agent as someone else");
ok((shown?.avatarUrl ?? "").startsWith("data:image/svg+xml,"), "the agent has a picture of its own, an inline SVG (no request)", shown?.avatarUrl?.slice(0, 40));
/** the person collaborators (not agents) of a tab, as it shows them */
const peopleIn = (page) =>
  page.evaluate(() =>
    [...window.__scenes.getApi().getAppState().collaborators.entries()]
      .filter(([key, c]) => !key.endsWith(":agent") && !c.isCurrentUser)
      .map(([key, c]) => ({ key, username: c.username, avatarUrl: c.avatarUrl ?? null })),
  );
const DOMAIN = ACCOUNT.split("@")[1];
ok(await until(B, (label) => [...window.__scenes.getApi().getAppState().collaborators.values()].some((c) => !c.isCurrentUser && c.username?.endsWith(label)), ` · ${DOMAIN} · agent working here`, 50), "B marks A's tab: \"<name> · <account> · agent working here\"", await peopleIn(B));
ok((await peopleIn(B)).some((p) => p.username.endsWith("agent working here") && (p.avatarUrl ?? "").startsWith("data:image/svg+xml,")), "A's avatar in B has the robot badge", await peopleIn(B));
ok((await peopleIn(A)).every((p) => p.username.endsWith(` · ${DOMAIN}`)), "A shows B (no agent there) with the account only (both owner: may see accounts)", await peopleIn(A));
await B.screenshot({ path: `${SHOTS}/agent-working-here.png` });
const agentVersion = await A.evaluate(async (id) => (await (await fetch(`/api/scenes/${id}/agent-version`)).json()).version, sceneId);
ok(!!agentVersion?.version && Date.parse(agentVersion.at) >= editedAt - 5_000, "the server stored the edit as an agent's", agentVersion);
ok(await until(B, () => [...window.__scenes.getApi().getAppState().collaborators.entries()].some(([key, c]) => key.endsWith(":agent") && !Object.keys(c.selectedElementIds ?? {}).length), undefined, 90), "its highlight goes after a few seconds, the agent stays");
ok(Date.now() - editedAt < 25_000, "the agent is still there", Date.now() - editedAt);
ok(await until(B, () => ![...window.__scenes.getApi().getAppState().collaborators.keys()].some((key) => key.endsWith(":agent")), undefined, AGONE), "the agent is gone from B about 30 s after its last change");
ok(Date.now() - editedAt < 30_000 + 6_000, "within about 30 s", Date.now() - editedAt);
await draw(A, [rect("user1", 800)]);
ok(await until(B, () => window.__scenes.getApi().getSceneElements().some((el) => el.id === "user1")), "B shows A's own next edit");
await sleep(300);
ok((await agentsIn(B)).length === 0, "the user's own edit shows no agent");

/** an agent shown in the tab: by its key's kind (live: "<connection>:agent", REST: "api-<user>:agent"), with an element highlighted */
const agentShown = (page, element, rest) =>
  until(page, ([element, rest]) =>
    [...window.__scenes.getApi().getAppState().collaborators.entries()].some(
      ([key, c]) => key.endsWith(":agent") && key.startsWith("api-") === rest && !!c.selectedElementIds?.[element],
    ), [element, rest], 50);
const agentVersionOf = (page) => page.evaluate(async (id) => (await (await fetch(`/api/scenes/${id}/agent-version`)).json()).version, sceneId);
ok(await until(B, () => ![...window.__scenes.getApi().getAppState().collaborators.keys()].some((key) => key.endsWith(":agent")), undefined, AGONE), "no agent shown before the next edit");

// 2b. edit_scene by name, the scene open and live in A: through the room as well
const named = await agent(A, { type: "scene-edit", name: NAME, requestId: `named-${RUN}`, add: [{ type: "rectangle", id: "agent2", x: 700, y: 300, width: 100, height: 100 }] });
ok(named?.ok === true && named.result?.home === "Kurviq cloud", "edit_scene(name) of the open scene is applied", named?.error ?? named?.result?.home);
ok(named?.result?.elements?.some((el) => el.id === "agent2") && named.result.addedIds?.includes("agent2"), "its result has the edit", named?.result?.addedIds);
ok(await until(A, () => window.__scenes.getApi().getSceneElements().some((el) => el.id === "agent2")), "it is on A's canvas at once");
ok(await until(B, () => window.__scenes.getApi().getSceneElements().some((el) => el.id === "agent2")), "B shows it");
ok(await agentShown(B, "agent2", false), "B shows the agent of A's connection (the live way), its element highlighted", await agentsIn(B));
ok((await agentsIn(A)).length === 0, "A doesn't show its own agent");
const namedVersion = await agentVersionOf(A);
ok(!!named?.result?.md5 && namedVersion?.version === named.result.md5, "its version is the room's seq, stored as the agent's", { md5: named?.result?.md5, namedVersion });
const again = await agent(A, { type: "scene-edit", name: NAME, requestId: `named-${RUN}`, add: [{ type: "rectangle", id: "agent2", x: 700, y: 300, width: 100, height: 100 }] });
ok(again?.ok === true && !!again.result?.alreadyApplied, "sent again with its requestId: not applied twice", again?.result?.alreadyApplied ?? again?.error);
ok(await until(B, () => ![...window.__scenes.getApi().getAppState().collaborators.keys()].some((key) => key.endsWith(":agent")), undefined, AGONE), "the agent is gone from B again");

// 2c. edit_scene by name of a scene not open in A: saved through the REST API, the room still shows the agent
const ELSEWHERE = `Elsewhere ${RUN}`;
await A.evaluate((name) => window.__scenes.create(name), ELSEWHERE);
ok(await until(A, (name) => window.__scenes.getState().current === name && !window.__scenes.getState().busy, ELSEWHERE), "A has another scene open");
const rest = await agent(A, { type: "scene-edit", name: NAME, requestId: `rest-${RUN}`, add: [{ type: "rectangle", id: "agent3", x: 1000, y: 300, width: 100, height: 100 }] });
ok(rest?.ok === true && rest.result?.home === "Kurviq cloud", "edit_scene(name) of a scene not open is saved", rest?.error ?? rest?.result);
ok(await until(B, () => window.__scenes.getApi().getSceneElements().some((el) => el.id === "agent3")), "B shows the saved edit");
ok(await agentShown(B, "agent3", true), "B shows the agent of the REST save, its element highlighted", await agentsIn(B));
const restShown = (await agentsIn(B)).find((shown) => shown.key.startsWith("api-"));
ok(/^Agent \(for .+\)$/.test(restShown?.username ?? "") && !!restShown?.pointer, "named after the account, with a cursor", restShown);
ok((await agentVersionOf(B))?.version === rest?.result?.md5, "the REST save is the agent's version", rest?.result?.md5);
ok(await until(B, () => ![...window.__scenes.getApi().getAppState().collaborators.keys()].some((key) => key.endsWith(":agent")), undefined, AGONE), "and gone a few seconds later");
await A.goto(`${BASE}/${encodeURIComponent(NAME)}`, { waitUntil: "domcontentloaded" });
ok(await ready(A), "A back in the scene");

// 3. short_link on the cloud scene
const linked = await agent(A, { type: "short-link", name: NAME, shortName: SHORT });
const links = linked?.result;
ok(linked?.ok === true && links?.shortLink === `${BASE}/pub/${SHORT}`, "short_link claims a short name for the cloud scene", linked);
ok(links?.longLink === `${BASE}/s/${sceneId}/${encodeURIComponent(NAME)}`, "the long link is the cloud scene's", links?.longLink);
ok(links?.generalAccess === "restricted" && /Only people/.test(links?.note ?? ""), "the scene is private: only its people open the links", links);
const read = await agent(A, { type: "short-link", name: NAME });
ok(read?.result?.shortLink === `${BASE}/pub/${SHORT}`, "reading the links keeps the short name", read?.result);

/** a signed-out visit: the short link's page (its title, the scene it names) and the public snapshot */
const strangerView = async () => {
  const page = await (await fetch(`${BASE}/pub/${SHORT}`)).text();
  const title = /<title>([^<]*)<\/title>/.exec(page)?.[1] ?? "";
  const snapshot = (await fetch(`${BASE}/api/scenes/${sceneId}/public`)).status;
  return { title, snapshot, names: page.includes(NAME) };
};
const closed = await strangerView();
ok(!closed.names && closed.snapshot === 404, "private: the short link names nothing to a stranger, no snapshot", closed);
const hidden = await fetch(`${BASE}/api/pub/${SHORT}`);
const hiddenText = await hidden.text();
ok(hidden.status === 404 && !hiddenText.includes(sceneId), "private: the short link's lookup names no scene (its id stays unknown)", { status: hidden.status, body: hiddenText.slice(0, 200) });

const ctxC = await browser.createIncognitoBrowserContext();
const C = await ctxC.newPage();
watch(C, "C");
await C.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
await signIn(C, STRANGER);
ok(await ready(C), "another account signed in");
const strangerCalls = await C.evaluate(async (id) => {
  const get = await fetch(`/api/scenes/${id}/short-link`);
  const put = await fetch(`/api/scenes/${id}/short-link`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "stolen-name" }) });
  const del = await fetch(`/api/scenes/${id}/short-link`, { method: "DELETE" });
  return [get.status, put.status, del.status];
}, sceneId);
ok(strangerCalls.every((status) => status === 404), "another account can neither read nor change its short link", strangerCalls);
const OTHER = `Other board ${RUN}`;
await C.evaluate((name) => window.__scenes.create(name), OTHER);
await draw(C, [rect("other1", 100)]);
await C.evaluate(() => window.__scenes.save());
const taken = await agent(C, { type: "short-link", name: OTHER, shortName: SHORT });
ok(taken?.ok === false && /already taken/.test(taken?.error ?? ""), "the name is taken for anyone else", taken);

const opened = await agent(A, { type: "short-link", name: NAME, access: "reader" });
ok(opened?.result?.generalAccess === "reader" && !opened?.result?.note, "generalAccess reader opens the links", opened);
let open = null;
for (let i = 0; i < 40 && !(open?.names && open.snapshot === 200); i++) {
  open = await strangerView(); // NOSONAR S9382: polling in order on purpose (the snapshot is written a few seconds after)
  await sleep(500); // NOSONAR S9382: polling in order on purpose
}
ok(open?.names && open.title.includes(NAME) && open.snapshot === 200, "link-readable: the short link's page names it, the snapshot is there", open);
const lookup = await (await fetch(`${BASE}/api/pub/${SHORT}`)).json();
ok(lookup.fileId === sceneId, "link-readable: the short link stands for the cloud scene", lookup);

const freed = await agent(A, { type: "short-link", name: NAME, shortName: null });
ok(freed?.result?.shortLink === null, "shortName null frees it", freed?.result);
ok((await fetch(`${BASE}/api/pub/${SHORT}`)).status === 404, "the short link is gone");
await agent(A, { type: "short-link", name: NAME, access: "restricted" });

ok(errors.length === 0, "no page errors", errors);
await browser.close();
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
