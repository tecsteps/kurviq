// Convergence fuzz test of live collaboration on cloud scenes: 2–8 simulated
// tabs (the tab's side, scenes-plugin/src/online/liveDoc.ts, driven as
// ./cloudLive.ts drives it) against the room (online/server/src/room/room.ts
// with its core) and a store in memory. Random edits (create, move, recolour,
// text, delete, restore, z-order), gestures (the element busy meanwhile, a
// preview of it to the others), each tab's ordered send queue held up by
// uploads, messages interleaved at random across tabs, connections dropped
// (with what was on its way), reconnects with the last seq, store failures
// (refused, retry), a full queue (the room refuses a batch as busy before
// reading or storing anything, retry: room/queueLimits.ts), reloads (a new LiveDoc from the last confirmed version,
// whose loading may fail), and server restarts (a new room on the same
// store). Tabs share browsers: each keeps its unanswered batches under its
// own id in its browser's store (cloudLive persist), a reload takes its own
// list and those of closed tabs if they wait on its base (savedToRestore).
// A browser keeps one saved canvas (whichever tab wrote it last, unsent work
// included); a reload, or a new tab, opens with it: its own, or a closed
// writer's taken over by one tab, is claimed; another open tab's gives way
// to the room's version (cloudLive startFrom, foreignCopyFix), and isn't
// written meanwhile: what the holding tab changes is kept apart in its
// browser (heldEdits), back after its reload, taken over by the next tab to
// start once it closed. Tabs go offline (no session) for a while, and a
// holding tab switches scenes (its stash is the copy it holds). A
// session may hand the scene to the controller (scene switched, given up),
// whose whole-scene merge saves it, and open again later. An old socket's
// frames may reach the room late, after the tab reconnected.
// Afterwards every tab and the store hold exactly the same elements,
// and every property has a value some tab gave it last (no tab's older edit
// came back over its newer one). Pure: no network, no timers.
//
//   LIVE_FUZZ_SEEDS=1000 excalidraw/node_modules/.bin/vitest run --config scenes-plugin/test/vitest.config.mts cloudConvergence
import { generateKeyBetween } from "fractional-indexing";
import { describe, expect, it } from "vitest";

import { applyBatch } from "../../online/server/src/room/core";
import { RoomBusy, WriteBudget } from "../../online/server/src/room/queueLimits";
import { Room } from "../../online/server/src/room/room";
import { LiveDoc, applyHeld, fieldsBetween, flatDoc, foreignCopyFix, heldEdits, heldLeft, roomDoc, savedToRestore, sceneWithHeld, startLive } from "../src/online/liveDoc";

import type { Conn, RoomStore } from "../../online/server/src/room/room";
import type { El, SceneState } from "../../online/server/src/room/core";
import type { Waiting } from "../../online/server/src/room/queueLimits";
import type { LiveBatch, LiveEl, SavedPending } from "../src/online/liveDoc";

/** the room's queue at its limit when `full()` says so (the batch is refused as busy, as live.ts sends it on: retry) */
class FullAtTimes extends WriteBudget {
  constructor(private readonly full: () => boolean) {
    super();
  }
  override refusal(room: Waiting, bytes: number) {
    return this.full() ? new RoomBusy("room") : super.refusal(room, bytes);
  }
}

const SEEDS = Number(process.env.LIVE_FUZZ_SEEDS ?? 200);
/** the run's time limit: a seed never ends (a loop) fails it instead of spinning on */
const FUZZ_TIMEOUT_MS = 60_000 + SEEDS * 25;

/** a small seeded generator (mulberry32) */
const rng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * The store in memory: what survives a server restart (elements, seq, batch
 * ids, which elements each seq changed, every version for a reload's base).
 * `failing()`: the next commit fails (the room refuses the batch, retry):
 * "before" it is stored, or "after" (stored, the answer lost).
 */
const memoryStore = (failing: () => "before" | "after" | null, onStored: (elements: El[], doc: SceneState["doc"]) => void = () => {}) => {
  // version 0: the empty scene with its background
  const stored: SceneState = { seq: 0, elements: new Map(), doc: { appState: { viewBackgroundColor: "#ffffff" } } };
  const batches = new Map<string, number>();
  const changed = new Map<number, string[]>();
  const versions = new Map<number, { elements: El[]; doc: SceneState["doc"] }>([[0, { elements: [], doc: structuredClone(stored.doc) }]]);
  const store: RoomStore = {
    load: async () => ({ seq: stored.seq, elements: new Map(stored.elements), doc: structuredClone(stored.doc) }),
    commit: async ({ expected, accepted, doc, batchId }) => {
      if (expected !== stored.seq) {
        throw new Error(`commit on ${expected}, store at ${stored.seq}`);
      }
      const fails = failing();
      if (fails === "before") {
        throw new Error("store unavailable");
      }
      stored.seq += 1;
      for (const el of accepted.elements) {
        stored.elements.set(el.id, el);
      }
      stored.doc = structuredClone(doc);
      batches.set(batchId, stored.seq);
      changed.set(stored.seq, accepted.elements.map((el) => el.id));
      versions.set(stored.seq, structuredClone({ elements: [...stored.elements.values()], doc: stored.doc }));
      onStored(accepted.elements, doc);
      if (fails === "after") {
        throw new Error("stored, the answer lost");
      }
      return stored.seq;
    },
    seqOfBatch: async (batchId) => batches.get(batchId) ?? null,
    landed: async (ids) => new Set(ids.filter((id) => batches.has(id))),
    changedSince: async (since) => {
      const ids = new Set<string>();
      for (let seq = since + 1; seq <= stored.seq; seq++) {
        changed.get(seq)?.forEach((id) => ids.add(id));
      }
      return [...ids];
    },
  };
  return { store, stored, versions };
};

type Tab = {
  name: string;
  live: LiveDoc;
  canvas: Map<string, LiveEl>;
  background: string;
  conn: Conn | null;
  /** messages to the room / from the room, in order (a socket keeps the order) */
  up: any[];
  down: any[];
  /** batches made and not sent yet, in order (the first may wait for its images) */
  queue: LiveBatch[];
  joined: boolean;
  /** its LiveDoc started (false: the base couldn't be read, nothing is sent) */
  started: boolean;
  made: number;
  /** the element of a gesture in progress */
  busy: string | null;
  /** elements shown as someone's preview */
  previews: Set<string>;
  /** the version a reload starts from */
  base: number | null;
  /** its id in its browser (a reload keeps it, a new tab gets another) */
  key: string;
  /** its browser: the kept batches of its tabs and which tabs are open */
  browser: Browser;
  /** opened with another open tab's copy (what it held): not written, sorted out when its session starts */
  held: { by: string; canvas: Map<string, LiveEl>; background: string; base: number | null; fromHolder?: boolean } | null;
  /** no network: no session starts, nothing connects */
  offline: boolean;
};

/**
 * A browser: its tabs' kept batches, which tabs are open, its one saved copy
 * of the scene (the canvas, written by whichever tab changed last, with the
 * seq that tab was at), and which tab took over a closed writer's copy (its
 * Web Lock).
 */
type Browser = {
  kept: Map<string, SavedPending>;
  open: Set<string>;
  copy: { canvas: Map<string, LiveEl>; background: string; base: number | null; by: string } | null;
  /** the scene's stored copy (the controller's stash), written by a holding tab switching away: the copy it holds */
  stash: { canvas: Map<string, LiveEl>; background: string; base: number | null; by: string; heldBy?: string } | null;
  adopted: Map<string, string>;
  /** what holding tabs changed, by tab (cloudLive saveHeld) */
  heldEdits: Map<string, unknown>;
};

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort((a, b) => a.localeCompare(b)).map((key) => [key, sortKeys((value as any)[key])]));
  }
  return value;
};
const canonical = (elements: Iterable<LiveEl>) => JSON.stringify([...elements].sort((a, b) => (a.id < b.id ? -1 : 1)).map(sortKeys));

/** the properties whose last value is checked (the z-order is repaired by the room) */
const CHECKED = ["x", "y", "width", "strokeColor", "text", "isDeleted"] as const;

const simulate = async (seed: number) => {
  const random = rng(seed);
  const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)];
  let storeDown: "before" | "after" | null = null;
  /** every token and background the store ever had */
  const committed = new Set<string>();
  const { store, stored, versions } = memoryStore(
    () => storeDown,
    (elements, doc) => {
      for (const el of elements) {
        for (const field of CHECKED) {
          if (typeof el[`${field}Tok`] === "string") {
            committed.add(el[`${field}Tok`] as string);
          }
        }
      }
      if (typeof doc.appState?.viewBackgroundColor === "string") {
        committed.add(doc.appState.viewBackgroundColor);
      }
    },
  );
  let clock = 1_000;
  let queueFull = false;
  const budget = new FullAtTimes(() => queueFull);
  let room = new Room("scene", store, () => ++clock, budget);
  let ids = 0;
  let nonces = 1;
  const nonce = () => nonces++;
  const newLive = () => new LiveDoc({ batchId: () => `b${seed}-${ids++}`, nonce });
  const tabCount = 2 + Math.floor(random() * 7);
  const browsers: Browser[] = Array.from({ length: 1 + Math.floor(random() * tabCount) }, () => ({ kept: new Map(), open: new Set(), copy: null, stash: null, adopted: new Map(), heldEdits: new Map() }));
  /** frames of closed sockets still on their way to the room */
  let late: Array<{ conn: Conn; message: any; tab: Tab }> = [];
  const tabs: Tab[] = Array.from({ length: tabCount }, (_, i) => ({
    name: `t${i}`,
    live: newLive(),
    canvas: new Map(),
    background: "#ffffff",
    conn: null,
    up: [],
    down: [],
    queue: [],
    joined: false,
    started: true,
    made: 0,
    busy: null,
    previews: new Set(),
    base: 0,
    key: `t${i}-k0`,
    browser: browsers[i % browsers.length],
    held: null,
    offline: false,
  }));
  /** every tab, also those closed for good (a scene switch) */
  const allTabs = [...tabs];
  /** the tabs closed for good while they held another tab's copy */
  const left = new Set<string>();
  for (const tab of tabs) {
    tab.browser.open.add(tab.key);
    tab.live.start(0, [], { viewBackgroundColor: "#ffffff" }); // the empty scene, version 0
  }

  /** per element property (and "background"), the tokens each tab gave it, in order */
  const history = new Map<string, Map<string, string[]>>();
  /** the tokens this tab slot made, in all its tabs (a closed one's included) */
  const ownTokens = (byTab: Map<string, string[]>, tab: Tab) =>
    [...byTab].filter(([key]) => key.startsWith(`${tab.name}-k`) || !!carried.get(tab.name)?.has(key)).flatMap(([, made]) => made);
  /** closed tabs whose kept edits a tab slot took onto its canvas: from then on its work (lost like its own) */
  const carried = new Map<string, Set<string>>();
  const record = (tab: Tab, key: string, token: string) => {
    if (!history.has(key)) {
      history.set(key, new Map());
    }
    const byTab = history.get(key)!;
    byTab.set(tab.key, [...(byTab.get(tab.key) ?? []), token]); // per tab (a new tab of the same slot is another tab)
  };
  const gave = (tab: Tab, id: string, patch: Record<string, unknown>) => {
    for (const field of CHECKED) {
      if (field in patch) {
        record(tab, `${id}.${field}`, patch[`${field}Tok`] as string);
      }
    }
  };
  /**
   * Edits a closed tab lost: never stored, and not in the browser's copy the
   * next tab opened (another tab wrote it last). They can't be anyone's last
   * edit, nor supersede what they saw.
   */
  const lost = new Set<string>();
  const createdWith = new Map<string, string>();
  /**
   * The causal oracle: every edit of a property carries a unique token
   * (`<field>Tok`, travelling with the property). An edit made after its tab
   * saw a token (the room's version, or its own canvas) supersedes it: a
   * superseded token can't be the final one (no older value comes back over
   * a newer one, nothing deleted comes back).
   */
  let tokens = 0;
  /** token → the edits made after seeing it */
  const supersededBy = new Map<string, Set<string>>();
  const supersede = (seen: unknown, by: string) => {
    if (typeof seen === "string") {
      supersededBy.set(seen, new Set([...(supersededBy.get(seen) ?? []), by]));
    }
  };
  const stamp = (tab: Tab, el: LiveEl, patch: Record<string, unknown>) => {
    for (const field of CHECKED) {
      if (field in patch) {
        const token = `${tab.name}#${tokens++}`;
        for (const seen of [tab.live.confirmedOf(el.id)?.[`${field}Tok`], el[`${field}Tok`]]) {
          // another open tab's unsent work, seen only through the browser's copy: ordered by arrival
          if (!tab.held || committed.has(seen as string)) {
            supersede(seen, token);
          }
        }
        patch[`${field}Tok`] = token;
      }
    }
  };

  /** the browser's copy, written by this tab (cloudLive ownElements: previews as the room's version) */
  const saveCopy = (tab: Tab) => {
    if (tab.held) {
      // cloudLive copyWrite: not while it holds another open tab's copy; its own edits are kept apart
      tab.browser.heldEdits.set(tab.key, structuredClone({ writer: tab.held.by, at: clock, ...heldEdits([...tab.canvas.values()], tab.held.canvas, { now: docOf(tab), loaded: { viewBackgroundColor: tab.held.background } }) }));
      return;
    }
    tab.browser.heldEdits.delete(tab.key); // in the browser's copy from now on
    const canvas = new Map<string, LiveEl>();
    for (const el of tab.canvas.values()) {
      const own = tab.previews.has(el.id) ? tab.live.confirmedOf(el.id) : tab.live.ownView(el);
      if (own) {
        canvas.set(el.id, structuredClone(own));
      }
    }
    tab.browser.copy = { canvas, background: tab.background, base: tab.started ? tab.live.seq : tab.base, by: tab.key };
  };

  /** a closed writer's copy: taken over by one tab (its Web Lock, held while it is open) */
  const adopt = (tab: Tab, writer: string) => {
    const holder = tab.browser.adopted.get(writer);
    if (tab.browser.open.has(writer) || (holder && holder !== tab.key && tab.browser.open.has(holder))) {
      return false;
    }
    tab.browser.adopted.set(writer, tab.key);
    return true;
  };

  /** the tokens kept edits carry */
  const heldTokens = (edits: unknown) => {
    const { elements, doc } = edits as { elements: Array<{ el: LiveEl; fields: string[] | null }>; doc: Record<string, unknown> };
    const tokens = new Set<string>();
    for (const { el, fields } of elements) {
      CHECKED.forEach((field) => (fields === null || fields.includes(`${field}Tok`)) && typeof el[`${field}Tok`] === "string" && tokens.add(el[`${field}Tok`] as string));
    }
    if (typeof doc.viewBackgroundColor === "string") {
      tokens.add(doc.viewBackgroundColor);
    }
    return tokens;
  };
  /** kept edits that didn't make it onto a scene (an element someone else made and never sent, gone) are lost */
  const loseMissing = (edits: unknown, elements: Iterable<LiveEl>, background: unknown) => {
    const there = new Set<string>([String(background)]);
    for (const el of elements) {
      CHECKED.forEach((field) => typeof el[`${field}Tok`] === "string" && there.add(el[`${field}Tok`] as string));
    }
    [...heldTokens(edits)].filter((token) => !there.has(token) && !committed.has(token)).forEach((token) => lost.add(token));
  };

  /** what of kept edits couldn't be put (another tab's unsent element) stays while that tab is open; else lost */
  const keepLeft = (browser: Browser, owner: string, left: unknown, edits: unknown, elements: Iterable<LiveEl>, background: unknown) => {
    const writer = (left as { writer?: string } | null)?.writer;
    if (left && writer !== undefined && browser.open.has(writer)) {
      browser.heldEdits.set(owner, left);
      return;
    }
    browser.heldEdits.delete(owner);
    loseMissing(edits, elements, background);
  };

  /** closed tabs' kept edits onto a joined tab's canvas, which sends them (cloudLive takeHeld: at each init, and at each sync) */
  const takeClosedHeld = (tab: Tab) => {
    const put = new Set<string>();
    for (const [owner, edits] of [...tab.browser.heldEdits]) {
      // (one whose save was sent before, its answer lost, goes whole again under the same change id: saveSent)
      if (owner !== tab.key && !tab.browser.open.has(owner) && !(edits as { batch?: string }).batch) {
        carried.set(tab.name, new Set([...(carried.get(tab.name) ?? []), owner]));
        putHeld(tab, edits);
        keepLeft(tab.browser, owner, heldLeft(look(tab), edits), edits, tab.canvas.values(), tab.background);
        heldTokens(edits).forEach((token) => put.add(token));
        saveCopy(tab);
      }
    }
    // two closed tabs changed the same property: the one put last wins (concurrent edits), the other is lost
    const there = canvasTokens(tab);
    [...put].filter((token) => !there.has(token) && !committed.has(token) && !leftTokens(tab.browser).has(token)).forEach((token) => lost.add(token));
  };
  const canvasTokens = (tab: Tab) => {
    const there = new Set<string>([tab.background]);
    for (const el of tab.canvas.values()) {
      CHECKED.forEach((field) => typeof el[`${field}Tok`] === "string" && there.add(el[`${field}Tok`] as string));
    }
    return there;
  };
  /** tokens still kept in the browser (left over, waiting for another tab's element) */
  const leftTokens = (browser: Browser) => new Set([...browser.heldEdits.values()].flatMap((edits) => [...heldTokens(edits)]));

  /**
   * A sync of the scene in a browser where it isn't open in a session
   * (cloudLive settle: another scene open there): closed tabs' kept edits
   * onto the room's latest version, saved whole against that version under
   * one change id (a lost answer: sent again, stored once).
   */
  const settleInBrowser = async (browser: Browser) => {
    for (const [owner, edits] of [...browser.heldEdits]) {
      if (!browser.open.has(owner)) {
        await saveWholeHeld(browser, owner, edits);
      }
    }
  };
  /** closed tabs' kept edits whose save was sent before (the answer lost): whole again under the same change id, never put on a canvas */
  const saveSent = async (browser: Browser) => {
    for (const [owner, edits] of [...browser.heldEdits]) {
      if (!browser.open.has(owner) && (edits as { batch?: string }).batch) {
        await saveWholeHeld(browser, owner, edits);
      }
    }
  };
  /** one closed tab's kept edits saved whole (cloudLive saveHeldWhole); a lost answer (stored or not): kept for the next sync */
  const saveWholeHeld = async (browser: Browser, owner: string, edits: unknown) => {
    const kept = edits as { batch?: string };
    kept.batch ??= `held-${seed}-${ids++}`;
    const state = await room.current(); // the scene read through its room (GET /api/scenes/<id>)
    const latest = { elements: [...state.elements.values()], appState: structuredClone(state.doc.appState ?? {}) };
    const put = sceneWithHeld(JSON.stringify(latest), edits);
    if (put.changed) {
      const fail = random();
      storeDown = fail < 0.1 ? "before" : fail < 0.3 ? "after" : null; // NOSONAR S3358: test odds
      try {
        await room.submitWhole(JSON.parse(put.json), kept.batch, String(stored.seq), { by: "u-test", role: "write", email: null });
      } catch {
        return; // kept for the next sync
      } finally {
        storeDown = null;
      }
    }
    keepLeft(browser, owner, put.left, edits, stored.elements.values(), stored.doc.appState?.viewBackgroundColor);
  };

  /** what holding tabs of the browser keep apart (heldEdits) is not lost: it goes to the room later */
  const keptApart = (tab: Tab, kept: Set<string>, except?: string) => {
    for (const [owner, edits] of tab.browser.heldEdits) {
      if (owner === except) {
        continue;
      }
      const { elements, doc } = edits as { elements: Array<{ el: LiveEl; fields: string[] | null }>; doc: Record<string, unknown> };
      for (const { el, fields } of elements) {
        CHECKED.forEach((field) => (fields === null || fields.includes(`${field}Tok`)) && typeof el[`${field}Tok`] === "string" && kept.add(el[`${field}Tok`] as string));
      }
      if (typeof doc.viewBackgroundColor === "string") {
        kept.add(doc.viewBackgroundColor);
      }
    }
  };

  /** a closed tab's copy another open tab took over: its kept list goes with it (that tab's to take) */
  const adoptedElsewhere = (tab: Tab, owner: string) => {
    const holder = tab.browser.adopted.get(owner);
    return !!holder && holder !== tab.key && tab.browser.open.has(holder);
  };

  /** kept edits onto the tab's canvas (cloudLive putHeld) */
  const putHeld = (tab: Tab, held: unknown) => {
    const put = applyHeld(look(tab), held);
    for (const el of put.elements) {
      tab.canvas.set(el.id, structuredClone(el));
    }
    if (typeof put.doc.viewBackgroundColor === "string") {
      tab.background = put.doc.viewBackgroundColor;
    }
  };

  const look = (tab: Tab) => (id: string) => tab.canvas.get(id);
  const docOf = (tab: Tab) => ({ viewBackgroundColor: tab.background });
  const show = (tab: Tab, shown: { elements: LiveEl[]; doc: Record<string, unknown> }) => {
    for (const el of shown.elements) {
      // the canvas never takes the room's version of an element the user is busy with (cloudLive putElements),
      // unless it was taken away under the gesture (someone's unsent element of a held copy)
      if (tab.canvas.has(el.id)) {
        expect(el.id, `${tab.name} shows a busy element (seed ${seed})`).not.toBe(tab.busy);
      }
      tab.canvas.set(el.id, el);
    }
    if (typeof shown.doc.viewBackgroundColor === "string") {
      tab.background = shown.doc.viewBackgroundColor;
    }
  };

  const connect = (tab: Tab) => {
    const id = `${tab.name}-${ids++}`;
    const conn: Conn = {
      id,
      person: { id, userId: `u-${tab.name}`, name: tab.name, avatar: null, color: "#000", role: "write" },
      email: `${tab.name}@example.com`,
      send: (message) => {
        if (tab.conn === conn) {
          tab.down.push(structuredClone(message));
        }
      },
      close: () => drop(tab),
      isOpen: () => tab.conn === conn,
    };
    tab.conn = conn;
    tab.joined = false;
    tab.up = [{ t: "hello", v: 1, seq: tab.live.seq, pending: tab.live.pendingIds() }];
    tab.down = [];
  };

  const drop = (tab: Tab, lateFrames = false) => {
    if (tab.conn) {
      const conn = tab.conn;
      tab.conn = null;
      room.leave(conn.id);
      if (lateFrames) {
        // buffered on the way (edge, tunnel): they reach the room later, maybe after the next hello
        late.push(...tab.up.filter((message) => message.t === "update").map((message) => ({ conn, message, tab })));
      }
    }
    tab.joined = false;
    tab.up = [];
    tab.down = [];
  };

  /** a late frame to arrive now: any old socket's, its frames in the order they were sent (one connection keeps its order) */
  const lateNext = () => {
    const conn = late[Math.floor(random() * late.length)].conn;
    return late.findIndex((frame) => frame.conn === conn);
  };

  const restart = () => {
    late = []; // the server's sockets are gone
    for (const tab of tabs) {
      drop(tab);
    }
    room = new Room("scene", store, () => ++clock, budget);
  };

  /** the first batch of the queue onto the socket (false: its images are still uploading) */
  const pump = (tab: Tab) => {
    if (tab.joined && tab.queue.length && random() < 0.75) {
      const batch = tab.queue.shift()!;
      tab.up.push({ t: "update", batch: { ...batch, elements: tab.live.outgoing(batch), doc: batch.doc ? roomDoc(batch.doc) : undefined } });
    }
  };

  const collect = (tab: Tab) => {
    if (!tab.joined || !tab.started) {
      return;
    }
    tab.live.localDoc(docOf(tab));
    show(tab, { elements: tab.live.catchUp(look(tab)), doc: {} });
    tab.queue.push(...tab.live.collect([...tab.canvas.values()], docOf(tab)));
    persist(tab);
  };

  /** the tab's unanswered batches into its browser's store, with the seq they wait on (cloudLive persist) */
  const persist = (tab: Tab) => {
    if (!tab.started) {
      return;
    }
    if (tab.live.inflight.length) {
      tab.browser.kept.set(tab.key, structuredClone({ seq: tab.live.seq, at: clock, batches: tab.live.inflight }));
    } else {
      tab.browser.kept.delete(tab.key);
    }
  };

  /** someone's preview ended without a change: the room's version again (or gone) */
  const takeBack = (tab: Tab, id: string) => {
    tab.previews.delete(id);
    const room = tab.live.confirmedOf(id);
    tab.live.forget(id);
    if (room) {
      tab.canvas.set(id, room);
    } else {
      tab.canvas.delete(id);
    }
  };

  /** a gesture's elements to the others, as a preview */
  const preview = (tab: Tab) => {
    if (!tab.conn || !tab.joined || !tab.busy) {
      return;
    }
    const elements = tab.live.unsentOf([...tab.canvas.values()]).filter((el) => el.id === tab.busy);
    for (const other of tabs) {
      if (other !== tab && other.conn && other.joined) {
        other.down.push({ t: "preview", elements: structuredClone(elements) });
      }
    }
  };

  /** one message from the tab to the room (as online/server/src/live.ts handles it) */
  const toRoom = async (tab: Tab) => {
    const conn = tab.conn!;
    const message = tab.up.shift();
    if (message.t === "hello") {
      await room.join(conn, typeof message.seq === "number" ? message.seq : null, message.pending);
      // the old socket's frames, buffered on the way, reach the room just after the new socket's hello
      const mine = late.filter((frame) => frame.tab === tab);
      if (mine.length && random() < 0.6) {
        late.splice(late.indexOf(mine[0]), 1);
        await submit(mine[0].conn, mine[0].message);
      }
      return;
    }
    await submit(conn, message);
  };

  const submit = async (conn: Conn, message: any) => {
    const fail = random();
    storeDown = fail < 0.05 ? "before" : fail < 0.08 ? "after" : null; // NOSONAR S3358: test odds
    queueFull = fail >= 0.08 && fail < 0.12;
    try {
      await room.submit(message.batch, { by: "u-test", role: "write", email: null, origin: conn.id });
      conn.send({ t: "ack", batch: message.batch.id });
    } catch (error) {
      // a late copy of a batch its tab gave up on is refused for good (the old socket is closed: nobody hears it)
      const final = String(error).includes("sent again under a new id");
      expect(final && tab_of(conn)?.conn === conn, "refused for good on an open socket").toBe(false);
      conn.send({ t: "refused", batch: message.batch.id, reason: String(error), retry: !final });
    } finally {
      storeDown = null;
      queueFull = false;
    }
  };

  const tab_of = (conn: Conn) => tabs.find((tab) => tab.conn === conn);

  /** one message from the room to the tab (as ../src/online/cloudLive.ts handles it) */
  const toTab = (tab: Tab) => {
    const message = tab.down.shift();
    receiveMessage(tab, message);
    persist(tab);
    saveCopy(tab);
  };

  const receiveMessage = (tab: Tab, message: any) => {
    tab.live.localDoc(docOf(tab));
    if (message.t === "init") {
      // the batches the room has are confirmed; the rest is collected anew (latest values, in order)
      tab.queue = [];
      const landed = tab.live.landed(message.landed ?? [], look(tab));
      tab.live.requeue();
      show(tab, tab.live.receive(message.seq, message.elements, flatDoc(message.doc), look(tab), null, landed));
      tab.joined = true;
      collect(tab);
      takeClosedHeld(tab); // onto the room's elements (cloudLive onInit takeHeld)
      collect(tab);
    } else if (message.t === "applied") {
      for (const el of message.elements) {
        tab.previews.delete(el.id);
      }
      show(tab, tab.live.receive(message.seq, message.elements, flatDoc(message.doc), look(tab), message.batch));
    } else if (message.t === "ack") {
      show(tab, tab.live.acked(message.batch, look(tab)));
    } else if (message.t === "refused") {
      expect(message.retry, `refused for good: ${message.reason}`).toBe(true);
      if (tab.live.inflight.some((sent) => sent.id === message.batch)) {
        drop(tab); // a new connection asks which batches the room has
      }
    } else if (message.t === "preview") {
      for (const el of message.elements as LiveEl[]) {
        if (!tab.live.pendingOn(el.id, look(tab))) {
          tab.live.shown(el);
          tab.canvas.set(el.id, { ...el });
          tab.previews.add(el.id);
        }
      }
    }
  };

  /** a reload: the canvas as the browser kept it (previews as the room's version), a new LiveDoc from the last confirmed seq */
  const reload = async (tab: Tab, asNewTab = false, fromStash = false) => {
    drop(tab);
    for (const id of [...tab.previews]) {
      takeBack(tab, id);
    }
    // the canvas as the browser saved it: a busy element with the room's waiting change (cloudLive ownElements)
    for (const el of [...tab.canvas.values()]) {
      tab.canvas.set(el.id, tab.live.ownView(el));
    }
    tab.busy = null;
    endGesture(tab);
    // the unanswered batches are kept in the browser (persist) and asked about after the reload
    persist(tab);
    const closedKey = tab.key;
    if (asNewTab) {
      // the tab closed; a new tab of the same browser opens the scene (the old one's list is a closed tab's)
      tab.browser.open.delete(tab.key);
      tab.key = `${tab.key.split("-k")[0]}-k${ids++}`;
      tab.browser.open.add(tab.key);
    }
    tab.queue = [];
    // the controller's base: the last seq the session confirmed (or the one it couldn't start from)
    let base = tab.started ? tab.live.seq : tab.base;
    tab.held = null;
    // the page opens with the browser's copy (whichever tab wrote it last, with the seq it was at), a switch back with the stash
    const copy = fromStash ? tab.browser.stash : tab.browser.copy;
    if (copy) {
      if (copy.by !== closedKey) {
        // this tab's edits that are not in it (and not stored) are gone, unless its kept list brings them back
        const kept = new Set<string>([copy.background]);
        for (const el of copy.canvas.values()) {
          CHECKED.forEach((field) => typeof el[`${field}Tok`] === "string" && kept.add(el[`${field}Tok`] as string));
        }
        keptApart(tab, kept);
        for (const byTab of history.values()) {
          ownTokens(byTab, tab).filter((token) => !committed.has(token) && !kept.has(token)).forEach((token) => lost.add(token));
        }
      }
      tab.canvas = new Map([...copy.canvas].map(([id, el]) => [id, structuredClone(el)]));
      tab.background = copy.background;
      base = copy.base;
      // this tab's copy (a reload), or a closed writer's taken over: claimed; another open tab's: held
      // (a stash a holding tab wrote is never taken over: its writer's work went on in the browser's copy)
      if (copy.by !== tab.key && (("heldBy" in copy && copy.heldBy) || !adopt(tab, copy.by))) {
        tab.held = { by: copy.by, canvas: new Map([...copy.canvas].map(([id, el]) => [id, structuredClone(el)])), background: copy.background, base: copy.base, fromHolder: "heldBy" in copy && !!copy.heldBy };
      }
    }
    // what this tab kept while it held a copy (a reload of it): back on the canvas (cloudLive restoreHeld)
    if (tab.browser.heldEdits.has(tab.key)) {
      const edits = tab.browser.heldEdits.get(tab.key);
      putHeld(tab, edits);
      // (a change to an element this copy lacks, another tab's unsent new one, is gone: as at a session start, HELDFIX)
      loseMissing(edits, tab.canvas.values(), tab.background);
      if (!tab.held) {
        saveCopy(tab);
      }
    }
    tab.live = newLive();
    tab.started = false;
    await start(tab, base);
  };

  const start = async (tab: Tab, base: number | null) => {
    tab.base = base;
    tab.live = newLive();
    tab.live.busy = new Set(tab.busy ? [tab.busy] : []);
    if (tab.offline) {
      tab.started = false;
      return;
    }
    if (tab.held && !tab.held.fromHolder && tab.browser.copy?.by === tab.held.by && adopt(tab, tab.held.by)) {
      tab.held = null; // its writer closed meanwhile (and nobody wrote the copy since): taken over
    }
    let loaded: { elements: LiveEl[]; doc: Record<string, unknown> } = { elements: [], doc: {} };
    if (tab.held) {
      // another open tab's copy: from the room's latest version (cloudLive startFrom)
      base = stored.seq;
      tab.base = base;
    }
    tab.started = await startLive(
      tab.live,
      { base: base === null ? null : String(base), dirty: true },
      { elements: [...tab.canvas.values()], doc: docOf(tab) },
      async (seq) => {
        if (random() < 0.3) {
          throw new Error("base not readable");
        }
        const version = structuredClone(versions.get(seq)!);
        loaded = { elements: version.elements as LiveEl[], doc: flatDoc(version.doc) };
        return structuredClone(loaded);
      },
      { tries: 2, wait: async () => {} },
    );
    if (tab.started) {
      // this tab's list and closed tabs' lists on this base (another open tab's copy: this tab's only)
      const held = tab.held;
      const { batches, drop: stale } = savedToRestore([...tab.browser.kept], { tab: tab.key, base: base === null ? null : String(base), alive: (owner) => !!held || tab.browser.open.has(owner) || adoptedElsewhere(tab, owner), now: clock });
      for (const owner of stale) {
        tab.browser.kept.delete(owner);
      }
      if (held) {
        // the room's version of what the copy differed in; what was changed here since stays
        const fix = foreignCopyFix([...tab.canvas.values()], held.canvas, loaded, { now: docOf(tab), loaded: { viewBackgroundColor: held.background } });
        for (const el of fix.elements) {
          tab.canvas.set(el.id, structuredClone(el));
        }
        for (const id of fix.remove) {
          tab.canvas.delete(id);
        }
        if (typeof fix.doc.viewBackgroundColor === "string") {
          tab.background = fix.doc.viewBackgroundColor;
        }
        // what of this tab's it no longer has (changes to someone's unsent new element) is gone
        const kept = new Set<string>([tab.background]);
        for (const el of tab.canvas.values()) {
          CHECKED.forEach((field) => typeof el[`${field}Tok`] === "string" && kept.add(el[`${field}Tok`] as string));
        }
        keptApart(tab, kept, tab.key); // its own kept edits are on the canvas now (or gone with it)
        for (const byTab of history.values()) {
          ownTokens(byTab, tab).filter((token) => !committed.has(token) && !kept.has(token)).forEach((token) => lost.add(token));
        }
        tab.held = null;
        saveCopy(tab); // the canvas changed (cloudLive putElements): written as this tab's
      }
      tab.live.restore(structuredClone(batches));
      persist(tab);
    } else {
      // nothing goes to the room: the canvas is never sent as if it were new (the app's controller merges it instead)
      expect(tab.live.inflight).toEqual([]);
    }
  };

  /**
   * The session lets go (scene switched, given up, closed by the room): its
   * kept list is void, the controller's whole-scene merge saves what the
   * canvas changed since its base (per property over the room's version,
   * this tab's value where both changed),
   * and the canvas takes the result. A session opens again later.
   */
  const handOver = async (tab: Tab) => {
    if (!tab.started) {
      return;
    }
    // Known limit of the controller's merge, not modelled: a batch that landed without its answer,
    // then undone here, looks unchanged against the controller's base (the room's version wins).
    for (const batch of tab.live.inflight) {
      if ((await store.seqOfBatch(batch.id)) !== null) {
        return;
      }
    }
    drop(tab);
    for (const id of [...tab.previews]) {
      takeBack(tab, id);
    }
    for (const el of [...tab.canvas.values()]) {
      tab.canvas.set(el.id, tab.live.ownView(el));
    }
    endGesture(tab);
    tab.queue = [];
    tab.browser.kept.delete(tab.key); // cloudLive leave()
    const base = new Map((versions.get(tab.live.seq ?? 0)?.elements ?? []).map((el) => [el.id, el as LiveEl]));
    // an element made here whose create landed without its answer: merged against what was sent first
    for (const batch of tab.live.inflight) {
      for (const sent of batch.elements) {
        if (!base.has(sent.el.id)) {
          base.set(sent.el.id, sent.el);
        }
      }
    }
    const current = await room.current();
    const elements = [];
    for (const el of tab.canvas.values()) {
      const was = base.get(el.id);
      const theirs = current.elements.get(el.id) as LiveEl | undefined;
      if (!theirs) {
        elements.push({ el: { ...el } });
      } else if (was) {
        const mine = fieldsBetween(was, el); // changed here since the base: this tab's value (the latest it made)
        if (mine.length) {
          elements.push({ el: { ...el }, base: was.version, fields: mine });
        }
      } else {
        // added on both sides (e.g. through another tab's copy): a clash; the user keeps theirs, this tab's values are dropped
        for (const field of CHECKED) {
          if (typeof el[`${field}Tok`] === "string" && el[`${field}Tok`] !== theirs[`${field}Tok`]) {
            lost.add(el[`${field}Tok`] as string);
          }
        }
      }
    }
    const background = tab.background !== (versions.get(tab.live.seq ?? 0)?.doc.appState?.viewBackgroundColor ?? "#ffffff") ? { appState: { viewBackgroundColor: tab.background } } : undefined;
    let seq = current.seq;
    if (elements.length || background) {
      seq = (await room.submit({ id: `merge-${ids++}`, elements, doc: background }, { by: "u-test", role: "write", email: null })).seq;
    }
    const after = await room.current();
    tab.canvas = new Map([...after.elements.values()].map((el) => [el.id, structuredClone(el) as LiveEl]));
    tab.background = (after.doc.appState?.viewBackgroundColor as string) ?? "#ffffff";
    tab.live = newLive();
    tab.started = false;
    tab.base = seq;
    saveCopy(tab);
  };

  const change = (tab: Tab, el: LiveEl, patch: Partial<LiveEl>) => {
    stamp(tab, el, patch);
    gave(tab, el.id, patch);
    if (random() < 0.5) {
      // in place, like Excalidraw's mutateElement
      Object.assign(el, patch, { version: el.version + 1, versionNonce: nonce() });
    } else {
      tab.canvas.set(el.id, { ...el, ...patch, version: el.version + 1, versionNonce: nonce() });
    }
  };

  const edit = (tab: Tab) => {
    // someone's preview is not edited here (the app takes it back unless its change follows)
    const all = [...tab.canvas.values()].filter((el) => !tab.previews.has(el.id)).sort((a, b) => ((a.index ?? "") < (b.index ?? "") ? -1 : 1));
    const live = all.filter((el) => !el.isDeleted);
    const kind = random();
    if (kind < 0.22 || !live.length) {
      const top = [...tab.canvas.values()].map((el) => el.index ?? "").sort((a, b) => (a < b ? -1 : Number(a > b))).at(-1) || null;
      const id = `${tab.name}-e${tab.made++}`;
      const text = random() < 0.3;
      const el: LiveEl = {
        id,
        type: text ? "text" : "rectangle",
        version: 1,
        versionNonce: nonce(),
        index: generateKeyBetween(top, null),
        x: Math.floor(random() * 500),
        y: Math.floor(random() * 500),
        width: 40,
        height: 20,
        strokeColor: "#000000",
        isDeleted: false,
        ...(text ? { text: "hi", originalText: "hi" } : {}),
      };
      stamp(tab, el, el);
      gave(tab, id, el);
      createdWith.set(id, el.xTok as string);
      tab.canvas.set(id, el);
    } else if (kind < 0.42) {
      const el = pick(live);
      change(tab, el, { x: (el.x as number) + Math.floor(random() * 40) - 20, y: (el.y as number) + 7 });
    } else if (kind < 0.52) {
      change(tab, pick(live), { strokeColor: pick(["#e03131", "#2f9e44", "#1971c2"]) });
    } else if (kind < 0.6) {
      const texts = live.filter((el) => el.type === "text");
      const el = texts.length ? pick(texts) : pick(live);
      change(tab, el, { text: `${el.text ?? ""}${pick(["a", "b", "c"])}` });
    } else if (kind < 0.67) {
      change(tab, pick(live), { isDeleted: true });
    } else if (kind < 0.72) {
      const deleted = all.filter((el) => el.isDeleted);
      if (deleted.length) {
        change(tab, pick(deleted), { isDeleted: false });
      }
    } else if (kind < 0.8) {
      // z-order: between two neighbours (may clash with another tab's: the room repairs)
      const at = Math.floor(random() * (all.length + 1));
      const lower = all[at - 1]?.index ?? null;
      const upper = all[at]?.index ?? null;
      if (lower === null || upper === null || lower < upper) {
        change(tab, pick(live), { index: generateKeyBetween(lower, upper) });
      }
    } else if (kind < 0.84) {
      const background = `bg-${tab.name}-${tokens++}`;
      for (const seen of [tab.live.confirmedFields().viewBackgroundColor, tab.background]) {
        if (!tab.held || committed.has(seen as string)) {
          supersede(seen, background);
        }
      }
      tab.background = background;
      record(tab, "background", background);
    } else if (kind < 0.92) {
      // a gesture: dragging or typing in an element, which the room's changes must not undo
      const el = tab.busy ? tab.canvas.get(tab.busy) : pick(live);
      if (el && !el.isDeleted) {
        tab.busy = el.id;
        tab.live.busy = new Set([el.id]);
        change(tab, el, el.type === "text" && random() < 0.5 ? { text: `${el.text ?? ""}z` } : { x: (el.x as number) + 3 });
        preview(tab);
      }
    } else {
      // the same element, two properties at once
      const el = pick(live);
      change(tab, el, { width: 10 + Math.floor(random() * 90), strokeColor: "#f08c00" });
    }
  };

  const endGesture = (tab: Tab) => {
    tab.busy = null;
    tab.live.busy = new Set();
  };

  for (const tab of tabs) {
    connect(tab);
  }
  const steps = 150 + Math.floor(random() * 250);
  for (let step = 0; step < steps; step++) {
    const roll = random();
    const tab = pick(tabs);
    if (roll < 0.28) {
      edit(tab);
      saveCopy(tab);
    } else if (roll < 0.36) {
      collect(tab);
    } else if (roll < 0.42) {
      pump(tab);
    } else if (roll < 0.6) {
      if (tab.conn && tab.up.length) {
        await toRoom(tab);
      }
    } else if (roll < 0.82) {
      if (tab.conn && tab.down.length) {
        toTab(tab);
      }
    } else if (roll < 0.86) {
      if (tab.busy) {
        endGesture(tab);
      } else if (tab.previews.size) {
        takeBack(tab, pick([...tab.previews]));
      }
      saveCopy(tab);
    } else if (roll < 0.88) {
      drop(tab, random() < 0.5); // with whatever was on its way, both directions (or the frames up arrive late)
    } else if (roll < 0.9) {
      if (late.length) {
        const [frame] = late.splice(lateNext(), 1);
        await submit(frame.conn, frame.message);
      } else {
        await handOver(tab);
      }
    } else if (roll < 0.94) {
      if (!tab.started) {
        await start(tab, tab.base);
      }
      if (tab.started && !tab.conn && !tab.offline) {
        connect(tab);
      }
    } else if (roll < 0.965) {
      await reload(tab, random() < 0.3);
    } else if (roll < 0.975) {
      // the network comes and goes
      tab.offline = !tab.offline;
      if (tab.offline) {
        drop(tab);
      }
    } else if (roll < 0.985) {
      if (tab.held && tabs.length > 1 && random() < 0.5) {
        // another scene, and the tab is closed there: this scene is never opened in it again
        saveCopy(tab);
        tab.browser.stash = { canvas: tab.held.canvas, background: tab.held.background, base: tab.held.base, by: tab.held.by, heldBy: tab.key };
        drop(tab);
        tab.browser.open.delete(tab.key);
        tabs.splice(tabs.indexOf(tab), 1);
        left.add(tab.key);
      } else if (tab.held) {
        // another scene and back: the stash is the copy it holds (its writer's), its own edits kept apart
        saveCopy(tab);
        tab.browser.stash = { canvas: tab.held.canvas, background: tab.held.background, base: tab.held.base, by: tab.held.by, heldBy: tab.key };
        await reload(tab, false, true);
      }
    } else if (roll < 0.99) {
      // a sync of the scene: a session takes closed tabs' kept edits, else another tab of the browser saves them
      if (tab.started && tab.joined) {
        await saveSent(tab.browser);
        takeClosedHeld(tab);
        collect(tab);
      } else if (!tab.started && !tab.offline) {
        await settleInBrowser(tab.browser);
      }
    } else {
      restart();
    }
  }

  // everyone back, gestures over, previews gone, everything delivered and confirmed; browsers sync (cloudLive settle)
  for (const browser of browsers) {
    await settleInBrowser(browser);
  }
  for (const tab of tabs) {
    tab.offline = false;
    endGesture(tab);
    for (let tries = 0; !tab.started; tries++) {
      expect(tries < 50, `${tab.name} can't start (seed ${seed})`).toBe(true);
      await start(tab, tab.base);
    }
    if (!tab.conn) {
      connect(tab);
    }
  }
  const converge = async () => {
    for (let round = 0; round < 20_000; round++) {
      for (const tab of tabs) {
        if (!tab.conn) {
          connect(tab); // after a refusal with retry: a new connection
        }
      }
      const waiting = tabs.filter((tab) => tab.up.length || tab.down.length || (tab.joined && tab.queue.length));
      if (late.length && (random() < 0.1 || !waiting.length)) {
        const [frame] = late.splice(lateNext(), 1);
        await submit(frame.conn, frame.message);
        continue;
      }
      if (!waiting.length) {
        for (const tab of tabs) {
          for (const id of [...tab.previews]) {
            takeBack(tab, id);
          }
          collect(tab);
        }
        if (!tabs.some((tab) => tab.queue.length)) {
          break;
        }
        continue;
      }
      const tab = pick(waiting);
      const roll = random();
      if (tab.queue.length && tab.joined && roll < 0.3) {
        pump(tab);
      } else if (tab.up.length && (roll < 0.65 || !tab.down.length)) {
        await toRoom(tab);
      } else if (tab.down.length) {
        toTab(tab);
      }
    }
  };
  await converge();
  // the browsers sync again (cloudLive settle): what waited for another tab's element now goes; an element nobody has: lost
  for (const browser of browsers) {
    for (let tries = 0; tries < 20; tries++) {
      await settleInBrowser(browser); // a lost answer: again (under the same change id)
    }
    for (const [owner, edits] of [...browser.heldEdits]) {
      if (!browser.open.has(owner)) {
        // only what can't be put is left: changes to elements the room never got
        const { elements, doc } = edits as { elements: Array<{ el: LiveEl }>; doc: Record<string, unknown> };
        expect(elements.filter(({ el }) => stored.elements.has(el.id)).length + Object.keys(doc).length, `kept edits of ${owner} left unsaved (seed ${seed})`).toBe(0);
        browser.heldEdits.delete(owner);
        loseMissing(edits, stored.elements.values(), stored.doc.appState?.viewBackgroundColor);
      }
    }
  }
  await converge();

  // a lost edit stored after all (a late frame) is not lost
  for (const token of committed) {
    lost.delete(token);
  }
  // a tab closed for good while it held another tab's copy (never opened the scene again): its last edits reached the room
  for (const [key, byTab] of history) {
    for (const [owner, made] of byTab) {
      const last = made.at(-1);
      if (left.has(owner) && last !== undefined) {
        // (or someone made an edit over it, after taking it)
        const over = (supersededBy.get(last)?.size ?? 0) > 0;
        expect(committed.has(last) || lost.has(last) || over, `${key}: ${last} of closed ${owner} stored (seed ${seed})`).toBe(true);
      }
    }
  }
  // nothing made in a tab is lost (unless its tab closed before it left, with another tab's copy kept)
  for (const tab of allTabs) {
    for (let n = 0; n < tab.made; n++) {
      const id = `${tab.name}-e${n}`;
      if (!lost.has(createdWith.get(id)!)) {
        expect(stored.elements.has(id), `${id} stored (seed ${seed})`).toBe(true);
      }
    }
  }
  const expected = canonical(stored.elements.values());
  const roomState = await room.current();
  expect(canonical(roomState.elements.values())).toBe(expected);
  for (const tab of tabs) {
    expect(tab.live.inflight).toEqual([]);
    tab.live.localDoc(docOf(tab));
    expect(tab.live.settled([...tab.canvas.values()]), `${tab.name} settled (seed ${seed})`).toBe(true);
    expect(canonical(tab.canvas.values()), `${tab.name} = store (seed ${seed})`).toBe(expected);
    expect(tab.background, `${tab.name} background (seed ${seed})`).toBe(stored.doc.appState?.viewBackgroundColor ?? "#ffffff");
  }
  // last writer wins: every property ends with some tab's last (kept) edit, never one a kept edit was made over
  const finalOf = (key: string) => (key === "background" ? stored.doc.appState?.viewBackgroundColor : stored.elements.get(key.split(".")[0])?.[`${key.split(".")[1]}Tok`]) as string | undefined;
  for (const [key, byTab] of history) {
    const final = finalOf(key);
    const lasts = [...byTab.values()].map((made) => made.filter((token) => !lost.has(token)).at(-1)).filter((token) => token !== undefined);
    if (lasts.length && final !== undefined) {
      expect(lasts, `${key}: ${final} is someone's last edit (seed ${seed})`).toContain(final);
    }
  }
  for (const el of stored.elements.values()) {
    for (const field of CHECKED) {
      const final = el[`${field}Tok`] as string;
      const over = [...(supersededBy.get(final) ?? [])].filter((token) => !lost.has(token));
      expect(over, `${el.id}.${field}: an edit made over it (${final}) is the final one (seed ${seed})`).toEqual([]);
    }
  }
  const finalBackground = stored.doc.appState?.viewBackgroundColor as string;
  expect([...(supersededBy.get(finalBackground) ?? [])].filter((token) => !lost.has(token)), `background: one made over is final (${finalBackground}, seed ${seed})`).toEqual([]);
  return { tabs: tabCount, elements: stored.elements.size, seq: stored.seq };
};

describe("live collaboration converges (fuzz)", () => {
  it(`${SEEDS} seeds: every tab ends with the store's elements`, async () => {
    let commits = 0;
    const from = Number(process.env.LIVE_FUZZ_FROM ?? 1);
    const deadline = Date.now() + FUZZ_TIMEOUT_MS - 5_000;
    for (let seed = from; seed < from + SEEDS; seed++) {
      const result = await simulate(seed);
      commits += result.seq;
      // a macrotask between seeds: the worker stays answerable (a timed-out or aborted run is stopped, not orphaned)
      await new Promise((resolve) => setImmediate(resolve));
      expect(Date.now() < deadline, `out of time at seed ${seed}`).toBe(true);
    }
    expect(commits).toBeGreaterThan(SEEDS);
  }, FUZZ_TIMEOUT_MS);
});

describe("per-property rebase of a late batch", () => {
  it("a move made on an older version keeps someone's newer colour", () => {
    const state: SceneState = { seq: 0, elements: new Map([["a", { id: "a", type: "rectangle", version: 3, versionNonce: 1, x: 0, strokeColor: "#000", index: "a0" } as El]]), doc: {} };
    let n = 10;
    applyBatch(state, { id: "colour", elements: [{ el: { ...state.elements.get("a")!, strokeColor: "#f00", version: 4, versionNonce: 2 }, base: 3, fields: ["strokeColor"] }] }, { now: 1, stamp: () => ++n });
    applyBatch(state, { id: "late", elements: [{ el: { id: "a", type: "rectangle", version: 4, versionNonce: 3, x: 50, strokeColor: "#000", index: "a0" }, base: 3, fields: ["x"] }] }, { now: 2, stamp: () => ++n });
    expect(state.elements.get("a")).toMatchObject({ x: 50, strokeColor: "#f00" });
  });
});
