// Cloud scenes e2e (phase 3, live collaboration): one account in two browsers (two contexts =
// two devices) on the same cloud scene. Both join the scene's room, see each other's cursor,
// draw at the same time (by script and with the mouse), one moves what the other drew, one loses
// its connection and draws meanwhile; afterwards both canvases and the server hold exactly the
// same elements. The echo (an element added in one tab until the other shows it) is measured:
// p50 / p95 printed. The pen (Drive's lock) never shows.
// Real Worker (CLOUD_SCENES on, CLOUD_ORIGIN = a local server) + fake Google: KURVIQ_URL
// (default http://localhost:8790), CHROME, ECHO_SAMPLES (default 40).
// Usage: node cloud-collab.mjs
import { createRequire } from "node:module";
const puppeteer = createRequire(import.meta.url)(new URL("../../../excalidraw/node_modules/puppeteer-core/cjs-entry-core.js", import.meta.url).pathname);

const BASE = process.env.KURVIQ_URL || "http://localhost:8790";
const SAMPLES = Number(process.env.ECHO_SAMPLES || 40);
const RUN = Date.now() % 100000;
const ACCOUNT = `collab${RUN}@example.test`;
const NAME = `Collab ${RUN}`;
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
/** the user changes an element (a new version, like Excalidraw's mutateElement) */
const change = (page, id, patch) =>
  page.evaluate(
    ({ id, patch }) => {
      const api = window.__scenes.getApi();
      const elements = api.getSceneElementsIncludingDeleted().map((el) =>
        el.id === id ? { ...el, ...patch, version: el.version + 1, versionNonce: crypto.getRandomValues(new Uint32Array(1))[0] >>> 1 } : el,
      );
      api.updateScene({ elements, captureUpdate: "IMMEDIATELY" });
    },
    { id, patch },
  );
/** the canvas as comparable content: id, version and content of every element (deleted ones too) */
const canvasOf = (page) =>
  page.evaluate(() =>
    window.__scenes
      .getApi()
      .getSceneElementsIncludingDeleted()
      .map((el) => `${el.id}:${el.version}:${el.isDeleted ? "x" : ""}:${Math.round(el.x)},${Math.round(el.y)}:${el.strokeColor}:${el.index}`)
      .sort()
      .join("|"),
  );
const liveIds = (page) => page.evaluate(() => window.__scenes.getApi().getSceneElements().map((el) => el.id).sort());
const sceneId = (page) => page.evaluate(async (name) => (await (await fetch("/api/scenes")).json()).scenes.find((s) => s.name === name)?.id, NAME);
const serverOf = (page, id) =>
  page.evaluate(async (id) => {
    const scene = await (await fetch(`/api/scenes/${id}`)).json();
    return (scene.elements ?? []).map((el) => `${el.id}:${el.version}:${el.isDeleted ? "x" : ""}:${Math.round(el.x)},${Math.round(el.y)}:${el.strokeColor}:${el.index}`).sort().join("|");
  }, id);

// 1. two devices of one account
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

// 2. a scene with a drawing, made in A, opened in B: both join its room
await A.evaluate((name) => window.__scenes.create(name), NAME);
await draw(A, [rect("start", 100)]);
await A.evaluate(() => window.__scenes.save());
ok(await live(A), "A is live in the scene's room", await A.evaluate(() => window.__cloudLive?.getView()));
const id = await sceneId(A);
await B.goto(`${BASE}/${encodeURIComponent(NAME)}`, { waitUntil: "domcontentloaded" });
ok(await ready(B), "B opened the scene");
ok(await live(B), "B is live in the scene's room", await B.evaluate(() => window.__cloudLive?.getView()));
ok(await until(B, () => window.__scenes.getApi().getSceneElements().some((el) => el.id === "start")), "B shows A's drawing");
ok(await B.evaluate(() => { const s = window.__cloudLive.session; const el = window.__scenes.getApi().getSceneElementsIncludingDeleted()[0]; return s.live.known.get(el.id) !== el && s.live.confirmed.get(el.id) !== el; }), "the live state keeps copies, not the editor's objects");
ok(await A.evaluate(() => !window.__pen?.session && !document.querySelector(".kq-pen__card, .kq-pen-chip")), "no pen on a cloud scene");

// 3. cursors: A's pointer over the canvas shows in B (with A's name), and B's in A
const pointerIn = (page) => page.evaluate(() => [...window.__scenes.getApi().getAppState().collaborators.values()].some((c) => !c.isCurrentUser && c.pointer));
for (let i = 0; i < 10; i++) {
  await A.mouse.move(400 + i * 10, 400); // NOSONAR S9382: in order on purpose
  await B.mouse.move(600 + i * 10, 300); // NOSONAR S9382: in order on purpose
  await sleep(60); // NOSONAR S9382: in order on purpose
}
// within 1 s of the last move (10 polls of 100 ms; the cursor goes at most 10 a second, POINTER_MS)
ok(await until(B, () => [...window.__scenes.getApi().getAppState().collaborators.values()].some((c) => !c.isCurrentUser && c.pointer), undefined, 10), "B sees A's cursor within 1 s");
ok(await until(A, () => [...window.__scenes.getApi().getAppState().collaborators.values()].some((c) => !c.isCurrentUser && c.pointer), undefined, 10), "A sees B's cursor within 1 s");
ok(await pointerIn(A), "A's collaborators carry a cursor");

// 4. echo: an element added in A until B shows it
await B.evaluate(() => {
  window.__seenAt = {};
  window.__scenes.getApi().onChange((elements) => {
    for (const el of elements) {
      if (el.id.startsWith("echo") && !window.__seenAt[el.id]) window.__seenAt[el.id] = performance.timeOrigin + performance.now();
    }
  });
});
const sentAt = {};
for (let i = 0; i < SAMPLES; i++) {
  const echoId = `echo${i}`;
  sentAt[echoId] = await A.evaluate((el) => { // NOSONAR S9382: in order on purpose
    const at = performance.timeOrigin + performance.now();
    const api = window.__scenes.getApi();
    api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), el], captureUpdate: "IMMEDIATELY" });
    return at;
  }, rect(echoId, 50 + (i % 20) * 70, 300 + Math.floor(i / 20) * 60));
  await sleep(250); // NOSONAR S9382: in order on purpose
}
await until(B, (n) => Object.keys(window.__seenAt).length >= n, SAMPLES);
const seenAt = await B.evaluate(() => window.__seenAt);
const echoes = Object.keys(sentAt).filter((k) => seenAt[k]).map((k) => seenAt[k] - sentAt[k]).sort((a, b) => a - b);
const pct = (p) => Math.round(echoes[Math.min(echoes.length - 1, Math.floor((p / 100) * echoes.length))]);
console.log(`ECHO local edit → seen in the other browser: n=${echoes.length} p50=${pct(50)} ms p95=${pct(95)} ms max=${Math.round(echoes.at(-1) ?? 0)} ms`);
ok(echoes.length === SAMPLES, "every echo arrived", echoes.length);
ok(pct(95) < 150, "p95 echo under 150 ms (local)", pct(95));

// 5. both draw at once, and each changes what the other drew
const writes = [];
for (let i = 0; i < 12; i++) {
  writes.push(draw(A, [rect(`a${i}`, 100 + i * 60, 500)]), draw(B, [rect(`b${i}`, 100 + i * 60, 600)]));
  if (i === 6) {
    writes.push(change(A, "b2", { x: 900 }), change(B, "a3", { strokeColor: "#e03131" }), change(A, "start", { y: 50 }), change(B, "start", { strokeColor: "#2f9e44" }));
  }
  await sleep(30); // NOSONAR S9382: in order on purpose
}
await Promise.all(writes);

// 6. a mouse-drawn rectangle in A (a gesture: previews, then one change)
await A.keyboard.press("r");
await A.mouse.move(300, 700);
await A.mouse.down();
for (let i = 1; i <= 10; i++) {
  await A.mouse.move(300 + i * 15, 700 + i * 6); // NOSONAR S9382: in order on purpose
  await sleep(30); // NOSONAR S9382: in order on purpose
}
await A.mouse.up();
await A.keyboard.press("Escape");

// 7. B loses its connection, draws meanwhile; it reconnects with its seq and sends what waited
await B.evaluate(() => window.__cloudLive.session?.ws?.close());
await draw(B, [rect("offline1", 1000, 200)]);
await change(B, "a5", { y: 450 });
ok(await live(B), "B is live again after the drop");

// 8. everything settles: both canvases and the server identical
const settled = async () => {
  for (let i = 0; i < 100; i++) {
    const [a, b] = [await canvasOf(A), await canvasOf(B)]; // NOSONAR S9382: polling in order on purpose
    if (a === b && a === (await serverOf(A, id))) return a; // NOSONAR S9382: polling in order on purpose
    await sleep(200); // NOSONAR S9382: polling in order on purpose
  }
  return null;
};
const final = await settled();
const differences = async () => {
  const [a, b, server] = [(await canvasOf(A)).split("|"), (await canvasOf(B)).split("|"), (await serverOf(A, id)).split("|")];
  return { onlyA: a.filter((x) => !b.includes(x)), onlyB: b.filter((x) => !a.includes(x)), notOnServer: a.filter((x) => !server.includes(x)), onlyServer: server.filter((x) => !a.includes(x)) };
};
ok(!!final, "both browsers and the server hold exactly the same elements", final ? undefined : await differences());
if (!final) {
  const bad = (await differences()).notOnServer.map((x) => x.split(":")[0]);
  for (const page of [A, B]) {
    console.log(JSON.stringify(await page.evaluate((ids) => { // NOSONAR S9382: in order on purpose
      const s = window.__cloudLive.session;
      const canvas = window.__scenes.getApi().getSceneElementsIncludingDeleted();
      return ids.map((id) => {
        const el = canvas.find((e) => e.id === id);
        return { id, canvas: el && [el.version, el.index], known: s.live.known.get(id) && [s.live.known.get(id).version, s.live.known.get(id).index], confirmed: s.live.confirmed.get(id) && [s.live.confirmed.get(id).version, s.live.confirmed.get(id).index], inflight: s.live.inflight.length, joined: s.joined, unsent: s.live.unsent.has(id), touched: [...(s.live.touched.get(id) ?? [])] };
      });
    }, bad)));
  }
}
const ids = await liveIds(A);
const expected = ["start", "offline1", ...Array.from({ length: 12 }, (_, i) => `a${i}`), ...Array.from({ length: 12 }, (_, i) => `b${i}`)];
ok(expected.every((e) => ids.includes(e)), "nothing drawn is lost", expected.filter((e) => !ids.includes(e)));
ok(ids.length === expected.length + SAMPLES + 1, "plus the echoes and the mouse-drawn rectangle", ids.length);
const startEl = await A.evaluate(() => window.__scenes.getApi().getSceneElements().find((el) => el.id === "start"));
ok(startEl?.y === 50 && startEl?.strokeColor === "#2f9e44", "two people changing one element: both properties kept", startEl && { y: startEl.y, strokeColor: startEl.strokeColor });
const moved = await B.evaluate(() => window.__scenes.getApi().getSceneElements().find((el) => el.id === "b2")?.x);
ok(moved === 900, "A's move of B's element reached B", moved);
ok(await until(A, () => window.__scenes.getState().dirty === false && window.__scenes.statusOf(window.__scenes.getState().current) === "synced"), "A: saved (the room confirmed everything)");
ok(await until(B, () => window.__scenes.getState().dirty === false), "B: saved");

// 9. follow: B follows A's viewport
await B.evaluate(() => {
  const api = window.__scenes.getApi();
  const other = [...api.getAppState().collaborators.entries()].find(([, c]) => !c.isCurrentUser);
  window.__cloudLive.following(); // the store exists
  api.updateScene({ appState: { zoom: { value: 1 }, scrollX: 0, scrollY: 0 } });
  window.__followed = other?.[0];
});
const followed = await B.evaluate(() => window.__followed);
await B.evaluate((socketId) => window.__cloudLive.onFollow({ socketId, username: "A" }), followed);
await A.evaluate(() => window.__scenes.getApi().updateScene({ appState: { scrollX: -2000, scrollY: -1500, zoom: { value: 1 } } }));
ok(
  await until(B, () => Math.abs(window.__scenes.getApi().getAppState().scrollX + 2000) < 5),
  "B follows A's viewport",
  await B.evaluate((followed) => ({
    scrollX: window.__scenes.getApi().getAppState().scrollX,
    followed,
    following: window.__cloudLive.following(),
    people: [...(window.__cloudLive.session?.people.values() ?? [])].map((p) => ({ id: p.person.id, viewport: p.viewport })),
  }), followed),
);

// 10. B opens a scene that doesn't exist yet; A creates it by drawing in it: B is live within seconds
const LATER = `Later ${RUN}`;
await B.goto(`${BASE}/${encodeURIComponent(LATER)}`, { waitUntil: "domcontentloaded" });
ok(await ready(B), "B opened a scene nobody made yet");
await sleep(3_000);
await A.goto(`${BASE}/${encodeURIComponent(LATER)}`, { waitUntil: "domcontentloaded" });
ok(await ready(A), "A opened it too");
ok(await until(A, (name) => window.__scenes.getState().current === name, LATER), "A shows it");
await sleep(1_000);
await draw(A, [rect("later1", 200, 200)]);
const drawnAt = Date.now();
ok(await until(A, (name) => window.__cloudLive?.session?.name === name && window.__cloudLive.getView().status === "live", LATER), "A is live in the new scene (its controller created it in the cloud)", await A.evaluate(() => ({ view: window.__cloudLive?.getView(), dirty: window.__scenes.getState().dirty })));
const createdAt = Date.now();
const bLive = await until(B, () => window.__cloudLive?.getView().status === "live" && !!window.__scenes.liveOwns?.(window.__scenes.getState().current), undefined, 80);
const joined = { afterCreate: (Date.now() - createdAt) / 1000, afterShape: (Date.now() - drawnAt) / 1000 };
ok(bLive, "B is live within 8 s of the scene appearing in the cloud", { ...joined, view: await B.evaluate(() => window.__cloudLive?.getView()), status: await B.evaluate(() => window.__scenes.statusOf(window.__scenes.getState().current)) });
if (!bLive) {
  console.log("A", JSON.stringify(await A.evaluate(() => ({ cur: window.__scenes.getState().current, url: location.pathname, status: window.__scenes.statusOf(window.__scenes.getState().current), dirty: window.__scenes.getState().dirty }))));
  console.log("B internals", JSON.stringify(await B.evaluate(async (name) => { const l = window.__cloudLive; const sc = window.__scenes; const cur = sc.getState().current; return { cur, home: sc.homeOf(cur)?.kind, starting: l.starting, session: !!l.session, ended: l.ended, paused: l.pausedUntil - Date.now(), target: l.target(), recheck: !!l.recheckTimer, handBacks: l.handBacks, listed: (await (await fetch("/api/scenes")).json()).scenes.filter((x) => x.name === name).map((x) => x.id) }; }, LATER)));
}
ok(bLive && joined.afterShape < 6, "B is live within a few seconds of A's first shape (a new cloud scene goes to the cloud right away)", joined);
console.log(`B live ${joined.afterCreate.toFixed(1)} s after the scene appeared in the cloud (${joined.afterShape.toFixed(1)} s after A's first shape)`);
ok(await until(B, () => window.__scenes.getApi().getSceneElements().some((el) => el.id === "later1")), "B shows A's shape");
await draw(B, [rect("later2", 400, 200)]);
ok(await until(A, () => window.__scenes.getApi().getSceneElements().some((el) => el.id === "later2")), "A sees B's shape (live both ways)");

// 11. a reload while offline (the service worker starts the app): live again once the network is back
// (QA 2026-12-11: the tab never learned who is signed in and stayed off)
ok(await until(B, () => !!navigator.serviceWorker?.controller, undefined, 200), "B: the service worker controls the page");
const cdpB = await B.target().createCDPSession();
const offlineB = async (on) => {
  await B.setOfflineMode(on);
  await cdpB.send("Network.emulateNetworkConditions", { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
};
await offlineB(true);
await B.evaluate(() => window.__cloudLive.session?.ws?.close());
await B.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
ok(await until(B, () => !!window.__scenes?.getApi() && !window.__scenes.getState().busy, undefined, 200), "B: reloaded offline (from the service worker)");
await draw(B, [rect("offline2", 600, 300)]);
await sleep(1_000);
await offlineB(false);
const onlineAt = Date.now();
ok(await until(B, () => window.__cloudLive?.getView().status === "live", undefined, 200), "B: live again after the offline reload", await B.evaluate(() => window.__cloudLive?.getView()));
console.log(`B live ${((Date.now() - onlineAt) / 1000).toFixed(1)} s after the network came back`);
ok(await until(A, () => window.__scenes.getApi().getSceneElements().some((el) => el.id === "offline2")), "A sees what B drew offline");
await draw(A, [rect("after1", 800, 300)]);
ok(await until(B, () => window.__scenes.getApi().getSceneElements().some((el) => el.id === "after1")), "B gets A's changes live again");

ok(errors.length === 0, "no page errors", errors);
await browser.close();
console.log(failed ? `${failed} FAILED` : "ALL PASS");
process.exit(failed ? 1 : 0);
