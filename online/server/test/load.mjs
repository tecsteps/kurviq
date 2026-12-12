// Load test of the live rooms of a running server (no Worker): signs requests
// like the Worker does (as smoke.mjs), opens the sockets and measures the
// echo: from a socket sending an update until another socket in the room gets
// it `applied` (and the same for cursors: pointer → presence). Both ends are
// in this process, so one clock. Scenarios:
//   a: 30 people (30 users, link "Can edit") in one scene
//   b: 200 rooms with two people each
//   c: a and b at once
// Modes (the cursor goes all the time: 10/s as the app's POINTER_MS, or
// POINTER_MS=50 for 20/s as before 2026-12-11):
//   real:   like the app (scenes-plugin/src/online/cloudLive.ts): drags of
//           1–3 s, 2–8 s apart; during a drag previews 20/s, one commit at its end
//   burst:  drags as in real, but a commit every 50 ms during them (the app's
//           SEND_TOGETHER_MS: e.g. typing without a pause)
//   steady: harsher still: a commit every 100 ms (10/s), all the time
// Usage (the server alone, e.g. a scratch stack):
//   EDGE_SECRET=… SERVER=http://localhost:18080 SCENARIO=a MODE=real SECONDS=60 node online/server/test/load.mjs
// Prints one JSON line with the numbers at the end.
import { randomBytes, randomInt } from "node:crypto";
import WebSocket from "ws";

const SERVER = process.env.SERVER ?? "http://localhost:18080";
const SECRET = process.env.EDGE_SECRET;
const SCENARIO = process.env.SCENARIO ?? "a";
const MODE = process.env.MODE ?? "real";
const SECONDS = Number(process.env.SECONDS ?? 60);
const BIG_ROOM = Number(process.env.BIG_ROOM ?? 30);
const PAIRS = Number(process.env.PAIRS ?? 200);
const POINTER_MS = Number(process.env.POINTER_MS ?? 100);
if (!SECRET) {
  throw new Error("EDGE_SECRET is missing");
}

const enc = new TextEncoder();
const key = await crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const run = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
const userOf = (n) => ({ sub: `load-${run}-${n}`, email: `load-${run}-${n}@example.com`, name: `Load ${n}`, avatar: null });

const headers = async (method, path, user) => {
  const ts = String(Date.now());
  const u = Buffer.from(JSON.stringify(user)).toString("base64url");
  const ip = "127.0.0.1";
  const sig = hex(await crypto.subtle.sign("HMAC", key, enc.encode(`kurviq-edge-v1\n${ts}\n${method}\n${path}\n${u}\n${ip}`)));
  return { "x-kurviq-user": u, "x-kurviq-ts": ts, "x-kurviq-ip": ip, "x-kurviq-sig": sig };
};
const api = async (method, path, user, body, tries = 20) => {
  const init = { method, headers: { ...(await headers(method, path, user)), "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) };
  const res = await fetch(SERVER + path, init); // NOSONAR S7044 S8476: test client of the local server under test, paths are the test's own
  const text = await res.text();
  if (res.status === 503 && tries > 1) {
    // the whole-scene gate is full (20 rooms are set up at once): its turn comes a moment later
    await new Promise((resolve) => setTimeout(resolve, 100));
    return api(method, path, user, body, tries - 1);
  }
  if (res.status >= 300) {
    throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
  }
  return text ? JSON.parse(text) : null;
};
const rect = (id, x, y, version) => ({ id, type: "rectangle", x, y, width: 40, height: 30, version, versionNonce: version, index: `a${id}`, strokeColor: "#000", isDeleted: false });
const sceneJson = (ids) => JSON.stringify({ type: "excalidraw", version: 2, elements: ids.map((id, i) => rect(id, i * 50, 0, 1)), appState: { viewBackgroundColor: "#fff" }, files: {} });

const stats = { echo: [], cursor: [], sent: 0, pointers: 0, applied: 0, refused: 0, busy: 0, closes: {}, errors: 0, joinFailures: 0 };
const sentAt = new Map(); // batch id → ms
let measuring = false;
let userNo = 0;

/** a scene with `people` users in it (the first owns it, the others edit through the link) */
const makeRoom = async (r, people) => {
  const users = Array.from({ length: people }, () => userOf(userNo++));
  for (const user of users) {
    await api("GET", "/api/scenes/me", user); // NOSONAR S9382: the users one after another, setup only
  }
  const ids = users.map((_, i) => `e${i}`);
  const created = await api("POST", "/api/scenes", users[0], { name: `load ${run} ${r}`, json: sceneJson(ids) });
  await api("PATCH", `/api/scenes/${created.id}/sharing`, users[0], { linkAccess: "write" });
  return { id: created.id, users, ids };
};

/** an `applied` someone else sent: its echo time */
const countApplied = (m, ownPrefix, now) => {
  const at = sentAt.get(m.batch);
  if (at !== undefined && !m.batch.startsWith(ownPrefix)) {
    stats.echo.push(now - at);
  }
};

/** a presence message: each cursor's delay (its y carries its send time, ms since start + 1e6) */
const countPresence = (m, now) => {
  for (const u of m.updates ?? []) {
    const y = u.pointer?.y;
    if (typeof y === "number" && y > 1e6) {
      stats.cursor.push(now - (y - 1e6));
    }
  }
};

/** what one socket receives, counted: echo of others' batches, cursor delay, refusals */
const measure = (m, ownPrefix, now) => {
  if (m.t === "refused") {
    stats.refused++;
    stats.busy += m.busy ? 1 : 0; // the room's queue was full (room/queueLimits.ts): not stored, a tab would send it again
  } else if (!measuring) {
    // outside the measured minute
  } else if (m.t === "applied" && m.batch) {
    countApplied(m, ownPrefix, now);
  } else if (m.t === "presence") {
    countPresence(m, now);
  }
};

const openSocket = async (room, i) => {
  const path = `/api/scenes/${room.id}/live`;
  const ws = new WebSocket(SERVER.replace("http", "ws") + path, { headers: await headers("GET", path, room.users[i]) }); // NOSONAR S7044: test client of the local server under test
  const me = { ws, el: room.ids[i], version: 1, x: i * 50, open: false, timers: [] };
  ws.on("message", (data) => measure(JSON.parse(data.toString()), `${room.id}:${i}:`, performance.now()));
  ws.on("close", (code) => {
    me.open = false;
    if (!stopping) {
      stats.closes[code] = (stats.closes[code] ?? 0) + 1;
    }
  });
  ws.on("error", () => stats.errors++);
  await new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
    ws.on("unexpected-response", (_req, res) => reject(new Error(`refused ${res.statusCode}`)));
  });
  const init = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("no init")), 15_000);
    ws.on("message", (data) => {
      if (JSON.parse(data.toString()).t === "init") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  ws.send(JSON.stringify({ t: "hello", v: 1 }));
  await init;
  me.open = true;
  let n = 0;
  me.commit = () => {
    if (!me.open) {
      return;
    }
    const id = `${room.id}:${i}:${n++}`;
    me.x += 3;
    const base = me.version;
    me.version++;
    sentAt.set(id, performance.now());
    if (measuring) {
      stats.sent++;
    }
    ws.send(JSON.stringify({ t: "update", batch: { id, elements: [{ el: rect(me.el, me.x, 0, me.version), base, fields: ["x"] }] } }));
  };
  me.preview = () => {
    if (me.open) {
      me.x += 3;
      ws.send(JSON.stringify({ t: "preview", elements: [rect(me.el, me.x, 0, me.version)] }));
    }
  };
  me.pointer = () => {
    if (!me.open) {
      return;
    }
    if (measuring) {
      stats.pointers++;
    }
    ws.send(JSON.stringify({ t: "pointer", x: me.x, y: performance.now() + 1e6, tool: "pointer", button: "up" }));
  };
  return me;
};

/** a number between a and b (in thousandths; crypto, so no analyser has to wonder) */
const rnd = (a, b) => a + (randomInt(0, 1001) / 1000) * (b - a);
let stopping = false;

/** drive one socket until stop (see the modes above) */
const drive = (me) => {
  const jitter = rnd(0, 1000);
  setTimeout(() => {
    me.timers.push(setInterval(me.pointer, POINTER_MS));
    if (MODE === "steady") {
      me.timers.push(setInterval(me.commit, 100));
      return;
    }
    const drag = () => {
      if (stopping) {
        return;
      }
      const every = setInterval(MODE === "burst" ? me.commit : me.preview, 50);
      me.timers.push(every);
      setTimeout(() => {
        clearInterval(every);
        me.commit(); // the gesture's end
        me.timers.push(setTimeout(drag, rnd(2000, 8000)));
      }, rnd(1000, 3000));
    };
    me.timers.push(setTimeout(drag, rnd(0, 4000)));
  }, jitter);
};

const pct = (arr, p) => {
  if (!arr.length) {
    return null;
  }
  const sorted = Float64Array.from(arr).sort();
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] * 10) / 10;
};

// setup
const t0 = Date.now();
const rooms = [];
if (SCENARIO === "a" || SCENARIO === "c") {
  rooms.push(await makeRoom("big", BIG_ROOM));
}
if (SCENARIO === "b" || SCENARIO === "c") {
  const made = [];
  for (let r = 0; r < PAIRS; r += 20) {
    made.push(...(await Promise.all(Array.from({ length: Math.min(20, PAIRS - r) }, (_, k) => makeRoom(`pair${r + k}`, 2))))); // NOSONAR S9382: 20 at a time, setup only
  }
  rooms.push(...made);
}
const sockets = [];
for (const room of rooms) {
  const opened = await Promise.allSettled(room.users.map((_, i) => openSocket(room, i))); // NOSONAR S9382: room by room, setup only
  for (const o of opened) {
    if (o.status === "fulfilled") {
      sockets.push(o.value);
    } else {
      stats.joinFailures++;
      console.error(`[load] join failed: ${o.reason?.message}`);
    }
  }
}
console.error(`[load] ${SCENARIO}/${MODE}: ${rooms.length} rooms, ${sockets.length} sockets ready in ${Date.now() - t0} ms`);

// run: 5 s warm-up, then SECONDS measured
for (const s of sockets) {
  drive(s);
}
await new Promise((r) => setTimeout(r, 5000));
measuring = true;
const cpu0 = process.cpuUsage();
const m0 = performance.now();
await new Promise((r) => setTimeout(r, SECONDS * 1000));
measuring = false;
const cpu = process.cpuUsage(cpu0);
const wall = performance.now() - m0;
stopping = true;
for (const s of sockets) {
  s.timers.forEach((t) => clearInterval(t));
  s.timers.forEach((t) => clearTimeout(t));
}
await new Promise((r) => setTimeout(r, 1500)); // late answers
const stillOpen = sockets.filter((s) => s.open).length;
for (const s of sockets) {
  s.ws.close();
}
const result = {
  scenario: SCENARIO,
  mode: MODE,
  pointerMs: POINTER_MS,
  seconds: SECONDS,
  rooms: rooms.length,
  sockets: sockets.length,
  stillOpen,
  commitsSent: stats.sent,
  commitsPerSec: Math.round(stats.sent / (wall / 1000)),
  echoDeliveries: stats.echo.length,
  echoMs: { p50: pct(stats.echo, 50), p95: pct(stats.echo, 95), p99: pct(stats.echo, 99), max: pct(stats.echo, 100) },
  cursorDeliveries: stats.cursor.length,
  cursorMs: { p50: pct(stats.cursor, 50), p95: pct(stats.cursor, 95), p99: pct(stats.cursor, 99) },
  refused: stats.refused,
  busy: stats.busy,
  closes: stats.closes,
  errors: stats.errors,
  joinFailures: stats.joinFailures,
  generatorCpuPct: Math.round(((cpu.user + cpu.system) / 1000 / wall) * 100),
  generatorRssMb: Math.round(process.memoryUsage().rss / 1048576),
};
console.log(JSON.stringify(result));
process.exit(0);
