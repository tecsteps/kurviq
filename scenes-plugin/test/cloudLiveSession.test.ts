// The live session of a cloud scene (src/online/cloudLive.ts) against a fake
// editor, socket, server and controller, with fake timers: what it sends,
// in which order, and what it tells the controller. LiveDoc itself is
// ./cloudLive.test.ts, the many-tab convergence ./cloudConvergence.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as externalStore from "../src/externalStore";
import * as liveDoc from "../src/online/liveDoc";
import * as livePresence from "../src/online/livePresence";
import * as liveRole from "../src/online/liveRole";

import { runModule } from "./runModule";

type El = { id: string; version: number; versionNonce: number; index?: string; [key: string]: unknown };

const rect = (id: string, extra: Partial<El> = {}): El => ({ id, type: "rectangle", version: 1, versionNonce: 1, x: 0, y: 0, strokeColor: "#000", index: `a${id}`, ...extra });

class FakeSocket {
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  readonly sent: any[] = [];
  closed: { code: number; reason: string } | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code: number, reason: string) {
    this.closed = { code, reason };
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  updates() {
    return this.sent.filter((message) => message.t === "update").map((message) => message.batch);
  }
}

const listeners = () => {
  const map = new Map<string, Set<(event?: any) => void>>();
  return {
    addEventListener: (type: string, fn: (event?: any) => void) => {
      if (!map.has(type)) {
        map.set(type, new Set());
      }
      map.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (event?: any) => void) => map.get(type)?.delete(fn),
    fire: (type: string, event?: any) => map.get(type)?.forEach((fn) => fn(event)),
  };
};

const setup = async ({
  took = { base: "3", dirty: false } as { base: string | null; dirty: boolean },
  ids = ["scene-id"] as (string | null)[],
  load = (_name?: string, _version?: string): Promise<{ json: string; version: string }> => Promise.reject(new Error("not loaded")),
  save = (_name: string, _json: string, _base?: string, _batch?: string): Promise<{ version: string; changed: boolean }> => Promise.reject(new Error("not saved")),
  elements = [rect("a")] as El[],
  put = (_url: string): Promise<{ ok: boolean }> => Promise.resolve({ ok: true }),
  fonts = [] as unknown[],
  idb = new Map<string, unknown>(),
  /** the tab's sessionStorage (the same map: a reload of this tab) */
  tabStorage = new Map<string, string>(),
  /** Web Locks: the tabs open in this browser (undefined: no Web Locks) */
  openTabs = undefined as Set<string> | undefined,
  /** the browser's localStorage (the same map: the same browser) */
  local = new Map<string, string>(),
} = {}) => {
  FakeSocket.all = [];
  let canvas = elements.map((el) => ({ ...el }));
  const appState: Record<string, any> = {
    name: "s",
    viewModeEnabled: false,
    selectedElementIds: {},
    scrollX: 0,
    scrollY: 0,
    zoom: { value: 1 },
    width: 800,
    height: 600,
    activeTool: { type: "selection" },
    viewBackgroundColor: "#ffffff",
  };
  const changeListeners = new Set<() => void>();
  const files: Record<string, any> = {};
  let collaborators = new Map<string, any>();
  const glows: Array<{ ids: string[]; label: string }> = [];
  const api = {
    getAppState: () => appState,
    getSceneElementsIncludingDeleted: () => canvas,
    getSceneElements: () => canvas.filter((el) => !el.isDeleted),
    getFiles: () => files,
    addFiles: () => {},
    updateScene: (update: { elements?: El[]; appState?: Record<string, unknown>; collaborators?: Map<string, any> }) => {
      if (update.elements) {
        canvas = update.elements;
      }
      if (update.collaborators) {
        collaborators = update.collaborators;
      }
      Object.assign(appState, update.appState ?? {});
    },
    onChange: (fn: () => void) => {
      changeListeners.add(fn);
      return () => changeListeners.delete(fn);
    },
    onUserFollow: () => () => {},
  };
  /** the user changes the canvas (Excalidraw's onChange follows) */
  const change = (next: El[] | null, state: Record<string, unknown> = {}) => {
    if (next) {
      canvas = next;
    }
    Object.assign(appState, state);
    changeListeners.forEach((fn) => fn());
  };
  let comments: unknown[] = [];
  const commentListeners = new Set<() => void>();
  const connectionState: { user: unknown; error: string | null } = { user: { email: "me@example.com" }, error: null };
  const connectionChecks: number[] = [];
  let nonce = 100;
  const adopted: Array<{ version: string; settled: boolean }> = [];
  const synced: unknown[] = [];
  const controllerListeners = new Set<() => void>();
  const controller = {
    liveHooks: null as any,
    sync: { readOnly: null as string | null },
    getState: () => ({ current: "s", dirty: true, sync: controller.sync }),
    homeOf: () => ({ capabilities: { presence: "live" } }),
    subscribe: (fn: () => void) => controllerListeners.add(fn),
    liveTakeOver: async (_name: string, take: () => void) => {
      take();
      return took;
    },
    liveAdopt: (_name: string, version: string, settled: boolean) => adopted.push({ version, settled }),
    syncNow: (options: unknown) => {
      synced.push(options);
      return Promise.resolve();
    },
  };
  const idQueue = [...ids];
  const cloudHome = {
    idOf: vi.fn(async () => (idQueue.length > 1 ? idQueue.shift()! : idQueue[0])),
    load: vi.fn(load),
    saveOnce: vi.fn((name: string, json: string, base: string, batch: string) => save(name, json, base, batch)),
  };
  const fetches: string[] = [];
  const fetchFake = vi.fn(async (url: string, init?: { method?: string }) => {
    if (url.startsWith("data:")) {
      return { blob: async () => "blob" };
    }
    fetches.push(`${init?.method ?? "GET"} ${url}`);
    return put(url);
  });
  const win = { ...listeners(), setInterval: (fn: () => void, ms: number) => setInterval(fn, ms) };
  const doc = { ...listeners(), hidden: false };
  const mod = runModule(
    new URL("../src/online/cloudLive.ts", import.meta.url),
    {
      "@excalidraw/excalidraw": {
        CaptureUpdateAction: { NEVER: "NEVER" },
        restoreElements: (els: El[]) => els.map((el) => ({ ...el })),
        viewportCoordsToSceneCoords: ({ clientX, clientY }: { clientX: number; clientY: number }) => ({ x: clientX, y: clientY }),
      },
      "../controller": { scenesController: controller },
      "../agentGlow": { showAgentChange: (_api: unknown, _before: unknown, after: El[], label: string) => glows.push({ ids: after.map((el) => el.id), label }) },
      "../comments/store": {
        commentStore: {
          editorList: () => comments,
          editorKey: () => JSON.stringify(comments),
          load: (list: unknown[]) => {
            comments = list ?? [];
            commentListeners.forEach((fn) => fn());
          },
          subscribe: (fn: () => void) => {
            commentListeners.add(fn);
            return () => commentListeners.delete(fn);
          },
        },
      },
      "../editDiff": { randomNonce: () => nonce++ },
      "../fonts": { fontsOf: () => fonts, registerSceneFonts: async () => {} },
      "../homes/cloud": { cloudHome },
      "../storage": { currentSpace: "" },
      "../externalStore": externalStore,
      "./drive": {
        connection: { subscribe: () => () => {}, remoteActive: () => true, getState: () => connectionState },
        checkConnection: async () => {
          connectionChecks.push(Date.now());
          return connectionState;
        },
      },
      "idb-keyval": {
        get: async (key: string) => idb.get(key),
        set: async (key: string, value: unknown) => void idb.set(key, structuredClone(value)),
        del: async (key: string) => void idb.delete(key),
        keys: async () => [...idb.keys()],
      },
      "./liveDoc": liveDoc,
      "./livePresence": livePresence,
      "./liveRole": liveRole,
    },
    {
      window: win,
      document: doc,
      WebSocket: FakeSocket,
      location: { protocol: "https:", host: "kurviq.test", reload: () => {} },
      navigator: {
        onLine: true,
        ...(openTabs
          ? {
              locks: {
                request: async (name: string, _options: unknown, callback: (lock: unknown) => unknown) => {
                  // held until the callback's promise settles (released), never for one that doesn't
                  const tab = name.startsWith("kurviq-live-tab:") ? name.replace("kurviq-live-tab:", "") : null;
                  const held = tab === null ? otherLocks : openTabs;
                  const key = tab ?? name;
                  const free = !held.has(key);
                  if (!free) {
                    return callback(null);
                  }
                  held.add(key);
                  const result = await callback({ name });
                  held.delete(key);
                  return result;
                },
                query: async () => ({ held: [...[...openTabs].map((tab) => `kurviq-live-tab:${tab}`), ...otherLocks].map((name) => ({ name })) }),
              },
            }
          : {}),
      },
      sessionStorage: { getItem: (key: string) => tabStorage.get(key) ?? null, setItem: (key: string, value: string) => void tabStorage.set(key, value) },
      localStorage: {
        getItem: (key: string) => local.get(key) ?? null,
        setItem: (key: string, value: string) => void local.set(key, value),
        removeItem: (key: string) => void local.delete(key),
      },
      crypto: globalThis.crypto,
      fetch: fetchFake,
      setInterval,
      clearInterval,
      HTMLCanvasElement: class {},
      FileReader: class {},
    },
  );
  const live = mod.cloudLive;
  live.attach(api);
  await vi.advanceTimersByTimeAsync(0);
  const socket = () => FakeSocket.all.at(-1)!;
  /** the room lets the socket in */
  const join = (init: Record<string, unknown> = {}) => {
    const ws = socket();
    ws.open();
    ws.receive({ t: "init", seq: 3, full: false, elements: [], doc: {}, you: { id: "me", userId: "u1", name: "Me", avatar: null, color: "#000", role: "write" }, people: [], ...init });
  };
  return {
    live,
    api,
    appState,
    files,
    change,
    canvas: () => canvas,
    collaborators: () => collaborators,
    glows,
    setComments: (list: unknown[]) => (comments = list),
    /** the user changes the comments (the comments' store tells its listeners, as the real one does) */
    commentChange: (list: unknown[]) => {
      comments = list;
      commentListeners.forEach((fn) => fn());
    },
    win,
    connectionState,
    connectionChecks,
    adopted,
    synced,
    controller,
    cloudHome,
    fetches,
    doc,
    socket,
    join,
    idb,
    setTook: (next: { base: string | null; dirty: boolean }) => (took = next),
  };
};

/** locks other than the tabs' (one per browser in these tests) */
const otherLocks = new Set<string>();

const other = { id: "o1", userId: "u2", name: "Other", avatar: null, color: "#f00", role: "write" };

beforeEach(() => {
  vi.useFakeTimers();
  otherLocks.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the live session", () => {
  it("a commenter's comments reach the room (the canvas is read only for them)", async () => {
    const t = await setup();
    t.join({ you: { ...other, id: "me", role: "comment" } });
    expect(t.appState.viewModeEnabled).toBe(true);
    t.setComments([{ id: "c1", text: "hi" }]);
    t.change(null);
    await vi.advanceTimersByTimeAsync(600);
    const [batch] = t.socket().updates();
    expect(batch.elements).toEqual([]);
    expect(batch.doc).toEqual({ kurviqComments: [{ id: "c1", text: "hi" }] });
  });

  it("a long hidden tab's paused session connects again for an agent's edit (flush)", async () => {
    const t = await setup();
    t.join();
    t.doc.hidden = true;
    t.doc.fire("visibilitychange");
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 2_000);
    expect(t.socket().closed?.reason).toBe("hidden");
    const sockets = FakeSocket.all.length;
    // the agent's edit: the controller pushes through the session
    const flushed = t.controller.liveHooks.flush("s");
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.all).toHaveLength(sockets + 1);
    t.join({ seq: 3 });
    t.change([{ ...rect("a"), x: 9, version: 2, versionNonce: 7 }]);
    await vi.advanceTimersByTimeAsync(100);
    const [batch] = t.socket().updates();
    t.socket().receive({ t: "applied", seq: 4, by: "u1", batch: batch.id, elements: [{ ...batch.elements[0].el, version: 3 }], doc: {} });
    await vi.advanceTimersByTimeAsync(100);
    expect(await flushed).toBe("4");
  });

  it("an edit in a paused hidden tab connects it again", async () => {
    const t = await setup();
    t.join();
    t.doc.hidden = true;
    t.doc.fire("visibilitychange");
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 2_000);
    const sockets = FakeSocket.all.length;
    t.change(null, { scrollX: 5 }); // nothing to send: stays paused
    expect(FakeSocket.all).toHaveLength(sockets);
    t.change([{ ...rect("a"), x: 9, version: 2, versionNonce: 7 }]);
    expect(FakeSocket.all).toHaveLength(sockets + 1);
  });

  it("viewports go at most 5 a second, the last one always", async () => {
    const t = await setup();
    t.join({ people: [other] });
    const before = t.socket().sent.length;
    for (let frame = 1; frame <= 60; frame++) {
      t.change(null, { scrollX: frame * 10 });
      await vi.advanceTimersByTimeAsync(16);
    }
    await vi.advanceTimersByTimeAsync(500);
    const viewports = t.socket().sent.slice(before).filter((message) => message.t === "viewport");
    expect(viewports.length).toBeLessThanOrEqual(7);
    expect(viewports.at(-1).x).toBe(-600);
  });

  it("presence as a whole stays within its budget", () => {
    const budget = new livePresence.RateBudget(30, 60, 0);
    let sent = 0;
    for (let ms = 0; ms < 10_000; ms += 5) {
      sent += budget.take(ms) ? 1 : 0;
    }
    expect(sent).toBeLessThanOrEqual(60 + 30 * 10);
    expect(sent).toBeGreaterThan(280);
  });

  it("the cursor goes at most every 100 ms, the latest of a burst included", () => {
    let now = 0;
    const sent: Array<[number, number]> = [];
    const cursor = new livePresence.LatestEvery<number>(100, (x) => sent.push([now, x]) > 0, () => now);
    cursor.offer(1); // the first goes at once
    for (let x = 2; x <= 9; x++) {
      now += 10;
      cursor.offer(x); // too soon: only the latest waits
    }
    expect(sent).toEqual([[0, 1]]);
    now = 100;
    vi.advanceTimersByTime(100);
    expect(sent).toEqual([
      [0, 1],
      [100, 9],
    ]);
    vi.advanceTimersByTime(1_000);
    expect(sent).toHaveLength(2); // nothing waiting: nothing more
  });

  it("the cursor: a waiting move is dropped on cancel, and one that couldn't go doesn't start a wait", () => {
    let now = 0;
    let open = false;
    const sent: number[] = [];
    const cursor = new livePresence.LatestEvery<number>(100, (x) => open && sent.push(x) > 0, () => now);
    cursor.offer(1); // not sent (e.g. alone in the scene)
    open = true;
    now = 10;
    cursor.offer(2); // so this one goes at once
    now = 20;
    cursor.offer(3);
    cursor.cancel(); // the pointer left the canvas
    now = 200;
    vi.advanceTimersByTime(200);
    expect(sent).toEqual([2]);
  });

  it("batches leave in order: a batch waiting for its image holds the later ones", async () => {
    let release: (value: { ok: boolean }) => void = () => {};
    const t = await setup({ put: () => new Promise((resolve) => (release = resolve)) });
    t.join();
    t.files.f1 = { id: "f1", mimeType: "image/png", dataURL: "data:image/png;base64,AA" };
    t.change([rect("a"), rect("img", { type: "image", fileId: "f1", status: "saved" })]);
    await vi.advanceTimersByTimeAsync(600);
    t.change([{ ...rect("a"), x: 50, version: 2, versionNonce: 8 }, rect("img", { type: "image", fileId: "f1", status: "saved" })]);
    await vi.advanceTimersByTimeAsync(600);
    expect(t.socket().updates()).toEqual([]); // the first still uploads its image: nothing overtakes it
    release({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    const updates = t.socket().updates();
    expect(updates.map((batch: any) => batch.elements.map((change: any) => change.el.id))).toEqual([["img"], ["a"]]);
  });

  it("an image whose upload failed is tried again; the scene is not saved until it is there", async () => {
    let ok = false;
    const t = await setup({ put: () => Promise.resolve({ ok }) });
    t.join();
    t.files.f1 = { id: "f1", mimeType: "image/png", dataURL: "data:image/png;base64,AA" };
    t.change([rect("a"), rect("img", { type: "image", fileId: "f1", status: "saved" })]);
    await vi.advanceTimersByTimeAsync(600);
    const [batch] = t.socket().updates();
    t.socket().receive({ t: "applied", seq: 4, by: "u1", batch: batch.id, elements: [{ ...batch.elements[0].el, version: 2 }], doc: {} });
    expect(t.adopted.at(-1)).toEqual({ version: "4", settled: false });
    ok = true;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(t.fetches.filter((call) => call.startsWith("PUT"))).toHaveLength(2);
    expect(t.adopted.at(-1)).toEqual({ version: "4", settled: true });
  });

  it("a server that couldn't store a batch: a new connection asks which batches the room has, the rest goes again with the latest values", async () => {
    const t = await setup();
    t.join();
    t.change([{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }]);
    await vi.advanceTimersByTimeAsync(600);
    t.change([{ ...rect("a"), x: 20, version: 3, versionNonce: 9 }]);
    await vi.advanceTimersByTimeAsync(600);
    const [first, second] = t.socket().updates();
    t.socket().receive({ t: "refused", batch: first.id, reason: "store down", retry: true });
    await vi.advanceTimersByTimeAsync(2_100);
    expect(FakeSocket.all).toHaveLength(2);
    t.socket().open();
    expect(t.socket().sent[0]).toMatchObject({ t: "hello", seq: 3, pending: [first.id, second.id] });
    t.join({ landed: [] }); // neither arrived
    await vi.advanceTimersByTimeAsync(100);
    const resent = t.socket().updates();
    expect(resent).toHaveLength(1);
    expect(resent[0].id).not.toBe(first.id);
    expect(resent[0].elements[0].el.x).toBe(20); // the latest value, never the older one after it
  });

  it("a batch that landed with its answer lost is not sent again: someone's newer change stays", async () => {
    const t = await setup();
    t.join();
    t.change([{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }]);
    await vi.advanceTimersByTimeAsync(600);
    const [mine] = t.socket().updates();
    t.socket().close(1006, "lost");
    await vi.advanceTimersByTimeAsync(2_000);
    t.socket().open();
    expect(t.socket().sent[0].pending).toEqual([mine.id]);
    // the room has it (seq 4), and someone moved the element on since (seq 5)
    t.join({ seq: 5, landed: [mine.id], elements: [{ ...rect("a"), x: 30, version: 9, versionNonce: 90 }] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.canvas()[0].x).toBe(30);
    expect(t.socket().updates()).toEqual([]);
    expect(t.adopted.at(-1)).toEqual({ version: "5", settled: true });
  });

  it("an element made here whose create landed unanswered, and that someone deleted since, stays deleted", async () => {
    const t = await setup({ elements: [] });
    t.join();
    t.change([rect("e")]);
    await vi.advanceTimersByTimeAsync(600);
    const [made] = t.socket().updates();
    t.socket().close(1006, "lost");
    await vi.advanceTimersByTimeAsync(2_000);
    t.socket().open();
    t.join({ seq: 5, landed: [made.id], elements: [{ ...rect("e"), isDeleted: true, version: 5, versionNonce: 50 }] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.canvas()[0].isDeleted).toBe(true);
    expect(t.socket().updates()).toEqual([]);
  });

  it("over a reload: unanswered batches are kept; one the room has is not sent again, one it doesn't is", async () => {
    const idb = new Map<string, unknown>();
    const tabStorage = new Map<string, string>();
    const first = await setup({ idb, tabStorage, elements: [rect("a"), rect("b")] });
    first.join();
    first.change([{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }, rect("b")]);
    await vi.advanceTimersByTimeAsync(600);
    first.change([{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }, { ...rect("b"), y: 7, version: 2, versionNonce: 9 }]);
    await vi.advanceTimersByTimeAsync(600);
    const [landed, lost] = first.socket().updates();
    expect((([...idb.values()][0]) as any).batches).toHaveLength(2);
    // the tab closes; days later it opens again from the browser's copy, based on seq 3
    const base = JSON.stringify({ elements: [rect("a"), rect("b")], appState: { viewBackgroundColor: "#ffffff" } });
    const again = await setup({
      idb,
      tabStorage,
      took: { base: "3", dirty: true },
      load: () => Promise.resolve({ json: base, version: "3" }),
      elements: [{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }, { ...rect("b"), y: 7, version: 2, versionNonce: 9 }],
    });
    again.socket().open();
    expect(again.socket().sent[0].pending).toEqual([landed.id, lost.id]);
    // a's move landed and someone moved it on since; b's never arrived
    again.join({ seq: 9, landed: [landed.id], elements: [{ ...rect("a"), x: 30, version: 9, versionNonce: 90 }] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(again.canvas().find((el) => el.id === "a")?.x).toBe(30);
    const sent = again.socket().updates();
    expect(sent.flatMap((batch: any) => batch.elements.map((change: any) => [change.el.id, change.fields]))).toEqual([["b", ["y"]]]);
  });

  it("a session that hands the scene back forgets its kept batches: reopened later, nobody's newer edit is reverted", async () => {
    const idb = new Map<string, unknown>();
    const tabStorage = new Map<string, string>();
    const first = await setup({ idb, tabStorage });
    first.join();
    first.change([{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }]);
    await vi.advanceTimersByTimeAsync(600);
    expect(idb.size).toBe(1);
    first.socket().close(4410, "gone for now"); // the session lets go; the controller's merge saves x 10 (seq 4)
    await vi.advanceTimersByTimeAsync(0);
    expect(idb.size).toBe(0);
    // later someone sets x 20 (seq 5); this tab opens the scene again, based on the controller's seq 4
    const base = JSON.stringify({ elements: [{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }], appState: { viewBackgroundColor: "#ffffff" } });
    const again = await setup({
      idb,
      tabStorage,
      took: { base: "4", dirty: false },
      load: () => Promise.resolve({ json: base, version: "4" }),
      elements: [{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }],
    });
    again.socket().open();
    expect(again.socket().sent[0].pending).toEqual([]);
    again.join({ seq: 5, elements: [{ ...rect("a"), x: 20, version: 9, versionNonce: 90 }] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(again.canvas()[0].x).toBe(20);
    expect(again.socket().updates()).toEqual([]);
  });

  it("a kept list waiting on another version than the controller's base is dropped, not asked about", async () => {
    const idb = new Map<string, unknown>();
    const tabStorage = new Map([["kurviq-live-tab", "tab-1"]]);
    const stale = { id: "old", elements: [{ el: { ...rect("a"), x: 10, version: 2, versionNonce: 8 }, base: 1, fields: ["x"] }] };
    idb.set("kurviq-live-pending:scene-id:tab-1", { seq: 3, at: Date.now(), batches: [stale] });
    const t = await setup({ idb, tabStorage, took: { base: "4", dirty: false } });
    t.socket().open();
    expect(t.socket().sent[0].pending).toEqual([]);
    expect(idb.size).toBe(0);
  });

  it("two tabs of one browser keep their own lists; a gone tab's list is taken over only when it waits on the same version", async () => {
    const idb = new Map<string, unknown>();
    const openTabs = new Set<string>();
    const x = await setup({ idb, openTabs, tabStorage: new Map([["kurviq-live-tab", "x"]]) });
    x.join();
    x.change([{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }]);
    await vi.advanceTimersByTimeAsync(600);
    const [fromX] = x.socket().updates();
    // tab y opens the same scene while x is open: x's list stays x's
    const y = await setup({ idb, openTabs, tabStorage: new Map([["kurviq-live-tab", "y"]]) });
    y.socket().open();
    expect(y.socket().sent[0].pending).toEqual([]);
    expect([...idb.keys()]).toEqual(["kurviq-live-pending:scene-id:x"]);
    // x is closed (its lock gone); tab z opens on the version x's list waits on: z asks about x's batch
    openTabs.delete("x");
    const z = await setup({ idb, openTabs, tabStorage: new Map([["kurviq-live-tab", "z"]]), took: { base: "3", dirty: false } });
    z.socket().open();
    expect(z.socket().sent[0].pending).toEqual([fromX.id]);
    expect([...idb.keys()]).toEqual(["kurviq-live-pending:scene-id:z"]);
  });

  it("a closed tab's list taken over: only values the canvas here still holds are claimed (another tab's copy reverts nothing)", async () => {
    const idb = new Map<string, unknown>();
    const openTabs = new Set<string>();
    // closed tab t1 sent a.x = 10 (never reached the room); the browser's canvas is t2's copy (x 0)
    const fromT1 = { id: "t1-batch", elements: [{ el: { ...rect("a"), x: 10, version: 2, versionNonce: 8 }, base: 1, fields: ["x"], edited: ["x"] }] };
    idb.set("kurviq-live-pending:scene-id:t1", { seq: 3, at: Date.now(), batches: [fromT1] });
    const base = JSON.stringify({ elements: [rect("a")], appState: { viewBackgroundColor: "#ffffff" } });
    const t3 = await setup({
      idb,
      openTabs,
      tabStorage: new Map([["kurviq-live-tab", "t3"]]),
      took: { base: "3", dirty: false },
      load: () => Promise.resolve({ json: base, version: "3" }),
    });
    t3.socket().open();
    expect(t3.socket().sent[0].pending).toEqual(["t1-batch"]);
    // not landed; someone set x 20 meanwhile (seq 4)
    t3.join({ seq: 4, landed: [], elements: [{ ...rect("a"), x: 20, version: 9, versionNonce: 90 }] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t3.canvas()[0].x).toBe(20);
    expect(t3.socket().updates()).toEqual([]);
  });

  it("a restored list whose values the canvas still holds is sent again (this tab's own copy)", async () => {
    const idb = new Map<string, unknown>();
    const mine = { id: "mine", elements: [{ el: { ...rect("a"), x: 10, version: 2, versionNonce: 8 }, base: 1, fields: ["x"], edited: ["x"] }] };
    idb.set("kurviq-live-pending:scene-id:me", { seq: 3, at: Date.now(), batches: [mine] });
    const base = JSON.stringify({ elements: [rect("a")], appState: { viewBackgroundColor: "#ffffff" } });
    const t = await setup({
      idb,
      tabStorage: new Map([["kurviq-live-tab", "me"]]),
      took: { base: "3", dirty: true },
      load: () => Promise.resolve({ json: base, version: "3" }),
      elements: [{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }],
    });
    t.socket().open();
    t.join({ seq: 4, landed: [], elements: [{ ...rect("a"), strokeColor: "#f00", version: 9, versionNonce: 90 }] });
    await vi.advanceTimersByTimeAsync(1_000);
    const sent = t.socket().updates();
    expect(sent.flatMap((batch: any) => batch.elements.map((change: any) => [change.el.id, change.fields, change.el.x, change.el.strokeColor]))).toEqual([["a", ["x"], 10, "#f00"]]);
  });

  it("an open tab's kept list stays fresh while it waits (offline for minutes: not taken for a closed tab's)", async () => {
    const idb = new Map<string, unknown>();
    const t = await setup({ idb, tabStorage: new Map([["kurviq-live-tab", "me"]]) });
    t.join();
    t.change([{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }]);
    await vi.advanceTimersByTimeAsync(600);
    t.socket().close(1006, "offline");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const saved = idb.get("kurviq-live-pending:scene-id:me") as { at: number };
    expect(Date.now() - saved.at).toBeLessThan(60_000);
  });

  it("a tab opened with another open tab's copy doesn't send that tab's unsent work: the room's version, and only what was changed here", async () => {
    const idb = new Map<string, unknown>();
    const openTabs = new Set<string>();
    const local = new Map<string, string>();
    const base = JSON.stringify({ elements: [rect("a"), rect("b")], appState: { viewBackgroundColor: "#ffffff" } });
    // tab x moved a (x 10), sent, no answer yet; the browser saved x's canvas (LocalData)
    const x = await setup({ idb, openTabs, local, tabStorage: new Map([["kurviq-live-tab", "x"]]), elements: [rect("a"), rect("b")] });
    x.join();
    x.change([{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }, rect("b")]);
    await vi.advanceTimersByTimeAsync(600);
    expect(x.live.copyWrite({ name: "s" })).toBe(true);
    // tab y opens with that copy (x is still open) and moves b before its session starts
    const copy = [{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }, rect("b")];
    const y = await setup({
      idb,
      openTabs,
      local,
      tabStorage: new Map([["kurviq-live-tab", "y"]]),
      ids: [null, "scene-id"],
      took: { base: "3", dirty: true },
      load: () => Promise.resolve({ json: base, version: "3" }),
      elements: copy,
    });
    y.controller.liveHooks.loaded("s", "browser");
    await vi.advanceTimersByTimeAsync(0);
    expect(y.live.copyWrite({ name: "s" })).toBe(false); // x's unsent work is not written as y's
    expect(y.controller.liveHooks.holds("s")).toBe(true); // nor synced by y's controller
    y.change([copy[0], { ...rect("b"), y: 5, version: 2, versionNonce: 9 }]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(y.canvas().find((el) => el.id === "a")!.x).toBe(0);
    y.join();
    await vi.advanceTimersByTimeAsync(1_000);
    const sent = y.socket().updates();
    expect(sent.flatMap((batch: any) => batch.elements.map((change: any) => [change.el.id, change.fields]))).toEqual([["b", ["y"]]]);
    expect(y.live.copyWrite({ name: "s" })).toBe(true);
    expect(JSON.parse(local.get("kurviq-live-copy")!)).toMatchObject({ tab: "y", scene: "s" });
  });

  it("a tab opened with a closed tab's copy takes it over (one tab only), against the seq its writer was at", async () => {
    const openTabs = new Set<string>();
    const local = new Map([["kurviq-live-copy", JSON.stringify({ space: "", scene: "s", tab: "gone", seq: 2, at: Date.now() })]]);
    const base = JSON.stringify({ elements: [rect("a")], appState: { viewBackgroundColor: "#ffffff" } });
    const loads: string[] = [];
    const elements = [{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }];
    const load = (_name?: string, seq?: string) => {
      loads.push(String(seq));
      return Promise.resolve({ json: base, version: "2" });
    };
    const y = await setup({ openTabs, local, tabStorage: new Map([["kurviq-live-tab", "y"]]), took: { base: "3", dirty: true }, load, elements });
    y.join();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(loads).toEqual(["2"]);
    expect(y.socket().updates().flatMap((batch: any) => batch.elements.map((change: any) => [change.el.id, change.fields, change.el.x]))).toEqual([["a", ["x"], 10]]);
    // a second tab with the same copy: y took it over (and is open)
    const z = await setup({ openTabs, local, tabStorage: new Map([["kurviq-live-tab", "z"]]), took: { base: "3", dirty: true }, load, elements });
    z.join();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(z.canvas()[0].x).toBe(0);
    expect(z.socket().updates()).toEqual([]);
  });

  it("a reload of the tab that wrote the copy: its offline edit is its own (last writer wins)", async () => {
    const openTabs = new Set<string>();
    const local = new Map([["kurviq-live-copy", JSON.stringify({ space: "", scene: "s", tab: "me", seq: 3, at: Date.now() })]]);
    const base = JSON.stringify({ elements: [rect("a")], appState: { viewBackgroundColor: "#ffffff" } });
    const t = await setup({
      openTabs,
      local,
      tabStorage: new Map([["kurviq-live-tab", "me"]]),
      took: { base: "3", dirty: true },
      load: () => Promise.resolve({ json: base, version: "3" }),
      elements: [{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }],
    });
    t.join({ seq: 4, elements: [{ ...rect("a"), x: 30, version: 9, versionNonce: 90 }] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.socket().updates().flatMap((batch: any) => batch.elements.map((change: any) => [change.el.id, change.el.x]))).toEqual([["a", 10]]);
  });

  it("a tab holding another open tab's copy keeps its own edits in the browser (offline): back after a reload, sent by the next tab once it is closed", async () => {
    const idb = new Map<string, unknown>();
    const openTabs = new Set<string>(["x"]);
    const local = new Map([["kurviq-live-copy", JSON.stringify({ space: "", scene: "s", tab: "x", seq: 3, at: Date.now() })]]);
    const copy = [{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }, rect("b")];
    const offline = [undefined as unknown as string];
    // tab y opens with x's copy while offline (no session), and works
    const y = await setup({ idb, openTabs, local, tabStorage: new Map([["kurviq-live-tab", "y"]]), ids: offline, elements: copy });
    y.controller.liveHooks.loaded("s", "browser");
    await vi.advanceTimersByTimeAsync(0);
    y.change([copy[0], { ...rect("b"), y: 5, version: 2, versionNonce: 9 }]);
    expect(y.live.copyWrite({ name: "s" })).toBe(false); // the browser's copy stays x's
    await vi.advanceTimersByTimeAsync(0);
    expect(idb.get("kurviq-live-held::s:y")).toMatchObject({ writer: "x", elements: [{ el: { id: "b", y: 5 }, fields: ["y"] }] });
    // y reloads (x's copy again): its edit is back on the canvas, still held
    openTabs.delete("y");
    const y2 = await setup({ idb, openTabs, local, tabStorage: new Map([["kurviq-live-tab", "y"]]), ids: offline, elements: copy });
    y2.controller.liveHooks.loaded("s", "browser");
    await vi.advanceTimersByTimeAsync(0);
    expect(y2.canvas().find((el) => el.id === "b")!.y).toBe(5);
    expect(y2.live.copyWrite({ name: "s" })).toBe(false);
    // y is closed; tab z (alone, its own copy) starts a session: y's edit goes to the room from z, once
    openTabs.delete("y");
    openTabs.delete("x");
    const base = JSON.stringify({ elements: [rect("a"), rect("b")], appState: { viewBackgroundColor: "#ffffff" } });
    const z = await setup({ idb, openTabs, tabStorage: new Map([["kurviq-live-tab", "z"]]), took: { base: "3", dirty: true }, load: () => Promise.resolve({ json: base, version: "3" }), elements: [rect("a"), rect("b")] });
    z.join();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(z.socket().updates().flatMap((batch: any) => batch.elements.map((change: any) => [change.el.id, change.fields, change.el.y]))).toEqual([["b", ["y"], 5]]);    // taken: the lock is free again (a tab opened again under y's id leaves its own edits to the next taker)
    expect(otherLocks.has("kurviq-live-adopt:held:y")).toBe(false);
  });

  it("a scene switched away from while holding another open tab's copy: the stash is that copy (under its writer), nothing is synced from it here", async () => {
    const idb = new Map<string, unknown>();
    const openTabs = new Set<string>(["x"]);
    const local = new Map([["kurviq-live-copy", JSON.stringify({ space: "", scene: "s", tab: "x", seq: 3, at: Date.now() })]]);
    const copy = [{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }, rect("b")];
    const y = await setup({ idb, openTabs, local, tabStorage: new Map([["kurviq-live-tab", "y"]]), ids: [undefined as unknown as string], elements: copy });
    y.controller.liveHooks.loaded("s", "browser");
    await vi.advanceTimersByTimeAsync(1_000);
    y.change([copy[0], { ...rect("b"), y: 5, version: 2, versionNonce: 9 }]);
    const stash = y.controller.liveHooks.stashing("s");
    expect(stash.elements.map((el: El) => [el.id, el.x, el.y])).toEqual([["a", 10, 0], ["b", 0, 0]]);
    y.controller.liveHooks.stashed("s");
    expect(JSON.parse(local.get("kurviq-live-stash::s")!)).toMatchObject({ tab: "x", heldBy: "y" });
    await vi.advanceTimersByTimeAsync(0);
    expect(idb.get("kurviq-live-held::s:y")).toMatchObject({ elements: [{ el: { id: "b", y: 5 }, fields: ["y"] }] });
    // another scene opens here: s (its stash x's copy, written by y holding it) is not synced by a controller, also once x is closed
    y.controller.liveHooks.loaded("t", null);
    expect(y.controller.liveHooks.holds("s")).toBe(true);
    openTabs.delete("x");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(y.controller.liveHooks.holds("s")).toBe(true);
    // a stash x wrote itself (x open): not synced from here either; once x is closed, it is
    local.set("kurviq-live-stash::s", JSON.stringify({ tab: "x", seq: 3, at: Date.now() }));
    openTabs.add("x");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(y.controller.liveHooks.holds("s")).toBe(true);
    openTabs.delete("x");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(y.controller.liveHooks.holds("s")).toBe(false);
  });

  it("a scene left while holding another tab's copy, never opened again: once both tabs are closed, the kept edits reach the room on its latest version", async () => {
    const idb = new Map<string, unknown>();
    const openTabs = new Set<string>(["x"]);
    const at = Date.now();
    const local = new Map([["kurviq-live-copy", JSON.stringify({ space: "", scene: "s", tab: "x", seq: 3, at })]]);
    const copy = [{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }, rect("b")];
    const y = await setup({ idb, openTabs, local, tabStorage: new Map([["kurviq-live-tab", "y"]]), ids: [undefined as unknown as string], elements: copy });
    y.controller.liveHooks.loaded("s", "browser");
    await vi.advanceTimersByTimeAsync(1_000);
    y.change([copy[0], { ...rect("b"), y: 5, version: 2, versionNonce: 9 }]);
    y.controller.liveHooks.stashing("s");
    y.controller.liveHooks.stashed("s");
    await vi.advanceTimersByTimeAsync(0);
    // z (on another scene) syncs while x and y are open: nothing yet
    const latest = JSON.stringify({ type: "excalidraw", elements: [{ ...rect("a"), x: 40, version: 5 }, rect("b"), rect("c")], appState: { viewBackgroundColor: "#000000" } });
    const saves: Array<[string, string, string | undefined]> = [];
    const batches: string[] = [];
    let answer = false; // the first save's answer is lost
    const z = await setup({
      idb,
      openTabs,
      local,
      tabStorage: new Map([["kurviq-live-tab", "z"]]),
      load: () => Promise.resolve({ json: latest, version: "7" }),
      save: (name, json, base, batch) => {
        batches.push(batch!);
        if (!answer) {
          answer = true;
          return Promise.reject(new Error("offline"));
        }
        saves.push([name, json, base]);
        return Promise.resolve({ version: "8", changed: true });
      },
    });
    z.change(null, { name: "u" });
    z.controller.liveHooks.loaded("u", null);
    expect(await z.controller.liveHooks.settle("s")).toBeNull();
    expect(saves).toHaveLength(0);
    // y goes to another scene and is closed, x too: y's edit goes on the room's latest version (x's work there stays), once
    openTabs.delete("y");
    openTabs.delete("x");
    expect(await z.controller.liveHooks.settle("s")).toBeNull();
    expect(saves).toHaveLength(0); // kept for the next sync, sent again under the same change id
    expect(idb.has("kurviq-live-held::s:y")).toBe(true);
    expect(await z.controller.liveHooks.settle("s")).toBeNull();
    expect(saves).toHaveLength(1);
    expect(batches).toHaveLength(2);
    expect(batches[1]).toBe(batches[0]);
    const [name, json, base] = saves[0];
    expect([name, base]).toEqual(["s", "7"]);
    const sent = JSON.parse(json);
    expect(sent.elements.map((el: El) => [el.id, el.x, el.y])).toEqual([["a", 40, 0], ["b", 0, 5], ["c", 0, 0]]);
    expect(sent.appState.viewBackgroundColor).toBe("#000000");
    expect(idb.has("kurviq-live-held::s:y")).toBe(false);
    expect(otherLocks.has("kurviq-live-adopt:held:y")).toBe(false);
    // the stash stays for a session only (x's later work may have gone through: a controller merge could put older values back)
    expect(JSON.parse(local.get("kurviq-live-stash::s")!)).toMatchObject({ tab: "x", seq: 3, at, heldBy: "y" });
    expect(z.controller.liveHooks.holds("s")).toBe(true);
    expect(await z.controller.liveHooks.settle("s")).toBeNull();
    expect(saves).toHaveLength(1);
    // x's work went on in the browser's copy after that stash: the stash is an old state of it, dropped
    local.set("kurviq-live-stash::s", JSON.stringify({ tab: "x", seq: 3, at, heldBy: "y" }));
    local.set("kurviq-live-copy", JSON.stringify({ space: "", scene: "s", tab: "x", seq: 4, at: at + 1 }));
    expect(await z.controller.liveHooks.settle("s")).toBe("drop");
    expect(local.has("kurviq-live-stash::s")).toBe(false);
  });

  it("kept edits whose save was sent before (the answer lost): the open scene's session doesn't put them on its canvas again, they go under the same change id", async () => {
    const idb = new Map<string, unknown>();
    idb.set("kurviq-live-held::s:y", { writer: "x", at: Date.now(), elements: [{ el: { ...rect("a"), x: 5, version: 2, versionNonce: 8 }, fields: ["x"] }], doc: {}, batch: "held-1" });
    const batches: string[] = [];
    // the room has it (stored before), someone moved a since: the room answers the same change id with its seq, nothing changes
    const latest = JSON.stringify({ elements: [{ ...rect("a"), x: 9, version: 4 }], appState: {} });
    const z = await setup({
      idb,
      openTabs: new Set<string>(),
      tabStorage: new Map([["kurviq-live-tab", "z"]]),
      elements: [{ ...rect("a"), x: 9, version: 4 }],
      load: () => Promise.resolve({ json: latest, version: "4" }),
      save: (_name, _json, _base, batch) => {
        batches.push(batch!);
        return Promise.resolve({ version: "4", changed: false });
      },
    });
    z.join();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(batches).toEqual(["held-1"]);
    expect(z.canvas().find((el) => el.id === "a")!.x).toBe(9);
    expect(z.socket().updates().flatMap((batch: any) => batch.elements)).toEqual([]);
    expect(idb.has("kurviq-live-held::s:y")).toBe(false);
  });

  it("a closed tab whose copy another tab took over, opened again (session restore): a new id, what it left stays with the tab that took it", async () => {
    otherLocks.add("kurviq-live-adopt:x");
    const tabStorage = new Map([["kurviq-live-tab", "x"]]);
    const t = await setup({ openTabs: new Set<string>(), tabStorage });
    t.controller.liveHooks.loaded("s", null);
    await vi.advanceTimersByTimeAsync(0);
    t.live.copyWrite({ name: "s" });
    expect(tabStorage.get("kurviq-live-tab")).not.toBe("x");
    // not taken over: the same id again
    const again = new Map([["kurviq-live-tab", "w"]]);
    const w = await setup({ openTabs: new Set<string>(), tabStorage: again });
    w.controller.liveHooks.loaded("s", null);
    await vi.advanceTimersByTimeAsync(0);
    w.live.copyWrite({ name: "s" });
    expect(again.get("kurviq-live-tab")).toBe("w");
  });

  it("a closed tab's kept list goes with its copy: not taken by another tab while the tab that took the copy over is open", async () => {
    const idb = new Map<string, unknown>();
    const openTabs = new Set<string>();
    const local = new Map([["kurviq-live-copy", JSON.stringify({ space: "", scene: "s", tab: "x", seq: 3, at: Date.now() })]]);
    const fromX = { id: "x-batch", elements: [{ el: { ...rect("a"), x: 10, version: 2, versionNonce: 8 }, base: 1, fields: ["x"], edited: ["x"] }] };
    idb.set("kurviq-live-pending:scene-id:x", { seq: 3, at: Date.now(), batches: [fromX] });
    // y opens with closed x's copy (takes it over), offline for now
    const y = await setup({ idb, openTabs, local, tabStorage: new Map([["kurviq-live-tab", "y"]]), ids: [undefined as unknown as string], elements: [{ ...rect("a"), x: 10, version: 2, versionNonce: 8 }] });
    y.controller.liveHooks.loaded("s", "browser");
    await vi.advanceTimersByTimeAsync(0);
    expect(y.live.copyWrite({ name: "s" })).toBe(true);
    // z starts a session meanwhile: x's list is y's to take
    const z = await setup({ idb, openTabs, tabStorage: new Map([["kurviq-live-tab", "z"]]), took: { base: "3", dirty: false } });
    z.socket().open();
    expect(z.socket().sent[0].pending).toEqual([]);
    expect(idb.has("kurviq-live-pending:scene-id:x")).toBe(true);
  });

  it("a copy saved before writers were recorded is held while another tab is open", async () => {
    const openTabs = new Set<string>(["x"]);
    const y = await setup({ openTabs, tabStorage: new Map([["kurviq-live-tab", "y"]]), ids: [undefined as unknown as string] });
    y.controller.liveHooks.loaded("s", "browser");
    await vi.advanceTimersByTimeAsync(0);
    expect(y.live.copyWrite({ name: "s" })).toBe(false);
    openTabs.delete("x");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(y.live.copyWrite({ name: "s" })).toBe(true);
  });

  it("a connection the server closes right after the init (a message too large) gives up instead of retrying forever", async () => {
    const t = await setup();
    for (let attempt = 0; attempt < 10 && FakeSocket.all.length && !t.synced.length; attempt++) {
      t.join();
      t.socket().close(1009, "too big");
      await vi.advanceTimersByTimeAsync(40_000);
    }
    expect(t.synced).toHaveLength(1); // the controller's save took over
    expect(FakeSocket.all.length).toBeLessThanOrEqual(9); // GIVE_UP_AFTER attempts after the first
  });

  it("an element too large for the room is not sent (no loop), and the chip says why", async () => {
    const t = await setup();
    t.join();
    t.change([{ ...rect("a"), text: "x".repeat(1_100_000), version: 2, versionNonce: 8 }]);
    await vi.advanceTimersByTimeAsync(600);
    expect(t.socket().updates()).toEqual([]);
    expect(t.live.getView().notice).toContain("larger than 1 MB");
    t.change([{ ...rect("a"), text: "short", version: 3, versionNonce: 9 }]);
    await vi.advanceTimersByTimeAsync(600);
    expect(t.socket().updates()).toHaveLength(1);
    expect(t.live.getView().notice).toBeNull();
  });

  it("a commenter is saved when the room lacks a setting the tab has (it can't write settings)", async () => {
    const t = await setup();
    t.appState.gridStep = 5;
    t.join({ you: { ...other, id: "me", role: "comment" }, doc: { appState: { viewBackgroundColor: "#ffffff" } } });
    expect(t.adopted.at(-1)).toEqual({ version: "3", settled: true });
  });

  it("a base that can't be loaded: the canvas is never sent as new, the controller's merge takes the scene", async () => {
    const t = await setup({ took: { base: "3", dirty: true } });
    await vi.advanceTimersByTimeAsync(3_500);
    expect(t.cloudHome.load).toHaveBeenCalledTimes(3);
    expect(FakeSocket.all).toEqual([]);
    expect(t.synced).toHaveLength(1);
  });

  it("opened before it was in the cloud: once the controller synced it, the session starts within a second", async () => {
    const t = await setup({ took: { base: null, dirty: true } });
    expect(FakeSocket.all).toEqual([]);
    t.setTook({ base: "3", dirty: false }); // the controller's sync gave it a base
    await vi.advanceTimersByTimeAsync(1_100);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("no base at all (never synced here): the controller's merge, no session", async () => {
    const t = await setup({ took: { base: null, dirty: true } });
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.all).toEqual([]);
    expect(t.synced).toHaveLength(1);
  });

  it("a scene another device creates a while after it was opened here joins within seconds (one look-up at a time)", async () => {
    // not there for the first 20 s (8 look-ups), then created on another device
    const t = await setup({ ids: [...Array.from({ length: 8 }, () => null), "scene-id"] });
    expect(FakeSocket.all).toEqual([]);
    t.live.follow(); // the controller's changes call follow again: still one look-up chain
    t.live.follow();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeSocket.all).toEqual([]);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(FakeSocket.all).toHaveLength(1);
    expect(t.socket().url).toContain("scene-id");
    expect(t.cloudHome.idOf.mock.calls.length).toBeLessThanOrEqual(11);
  });

  it("a passive receiver is saved after someone's change (fonts: the room keeps every font ever used)", async () => {
    const font = { id: "f-a", family: "A" };
    const t = await setup({ fonts: [font] });
    t.join({ doc: { appState: { viewBackgroundColor: "#ffffff" }, kurviqFonts: [font, { id: "f-b", family: "B" }] } });
    t.socket().receive({ t: "applied", seq: 4, by: "u2", batch: "theirs", elements: [{ ...rect("a"), strokeColor: "#f00", version: 2, versionNonce: 5 }], doc: {} });
    expect(t.adopted.at(-1)).toEqual({ version: "4", settled: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(t.socket().updates()).toEqual([]); // nothing of this tab's to send
  });

  it("someone's preview is not this tab's content (the controller and the saved canvas get the room's version)", async () => {
    const t = await setup();
    t.join({ people: [other], elements: [rect("a")] });
    t.socket().receive({ t: "presence", updates: [{ from: "o1", preview: [{ ...rect("a"), x: 300, version: 9, versionNonce: 9 }, rect("ghost", { version: 2 })] }] });
    expect(t.canvas().map((el) => el.id).sort((a, b) => a.localeCompare(b))).toEqual(["a", "ghost"]);
    const own = t.controller.liveHooks.own(t.canvas());
    expect(own).toEqual([rect("a")]);
    await vi.advanceTimersByTimeAsync(600);
    expect(t.socket().updates()).toEqual([]);
  });

  it("a room change to an element being typed in waits for the end of the typing, and is never sent back", async () => {
    const t = await setup();
    t.join({ elements: [rect("t", { type: "text", text: "hi" })] });
    t.change(null, { editingTextElement: { id: "t" } });
    t.change([rect("t", { type: "text", text: "hi there", version: 2, versionNonce: 50 })]);
    t.socket().receive({ t: "applied", seq: 4, by: "u2", batch: "theirs", elements: [rect("t", { type: "text", text: "hi", strokeColor: "#f00", version: 2, versionNonce: 60 })], doc: {} });
    expect(t.canvas()[0]).toMatchObject({ text: "hi there", strokeColor: "#000" }); // the typing goes on undisturbed
    t.change(null, { editingTextElement: null });
    await vi.advanceTimersByTimeAsync(600);
    expect(t.canvas()[0]).toMatchObject({ text: "hi there", strokeColor: "#f00" });
    const [batch] = t.socket().updates();
    expect(batch.elements[0].fields).toEqual(["text"]);
    expect(batch.elements[0].el.strokeColor).toBe("#f00");
  });
});

describe("an agent in the live session", () => {
  const AGENT = { id: "o1:agent", name: "Agent (for Other)", color: "#7048e8" };
  const sentUpdates = (t: Awaited<ReturnType<typeof setup>>) => t.socket().sent.filter((message) => message.t === "update");

  it("sends the user's changes first, then the agent's edit marked as the agent's", async () => {
    const t = await setup();
    t.join({ elements: [rect("a")] });
    t.change([{ ...rect("a"), x: 5, version: 2, versionNonce: 8 }]); // the user's, not sent yet
    t.controller.liveHooks.agentEdit(() => t.change([...t.canvas(), rect("b")]));
    await vi.advanceTimersByTimeAsync(0);
    const [mine, agents] = sentUpdates(t);
    expect(mine.agent).toBeUndefined();
    expect(mine.batch.elements.map((change: any) => change.el.id)).toEqual(["a"]);
    expect(agents.agent).toBe(true);
    expect(agents.batch.elements.map((change: any) => change.el.id)).toEqual(["b"]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sentUpdates(t)).toHaveLength(2); // nothing twice
  });

  it("a room change held for a gesture is on the canvas before the agent's edit is merged, and never sent back as the agent's", async () => {
    const t = await setup();
    t.join({ people: [other], elements: [rect("t", { type: "text", text: "hi" })] });
    t.change(null, { editingTextElement: { id: "t" } });
    // someone else's change to the element being typed in: held until the typing ends
    t.socket().receive({ t: "applied", seq: 4, by: "o1", batch: "theirs", elements: [rect("t", { type: "text", text: "hi", strokeColor: "#f00", version: 2, versionNonce: 60 })], doc: {} });
    expect(t.canvas()[0].strokeColor).toBe("#000");
    t.appState.editingTextElement = null; // the typing ended, no canvas change seen yet
    let seen: El[] = [];
    // apply reads the canvas when it is called (cowork.ts applyToCanvas), as an agent's edit does
    t.controller.liveHooks.agentEdit(() => {
      seen = t.canvas().map((el) => ({ ...el }));
      t.change([...t.canvas(), rect("b")]);
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.find((el) => el.id === "t")?.strokeColor).toBe("#f00"); // the room's change came first
    expect(t.canvas().find((el) => el.id === "t")?.strokeColor).toBe("#f00");
    const marked = sentUpdates(t).filter((message: any) => message.agent);
    expect(marked.flatMap((message: any) => message.batch.elements.map((change: any) => change.el.id))).toEqual(["b"]);
  });

  it("not live: the edit is applied and goes later as an ordinary change", async () => {
    const t = await setup();
    let applied = false;
    t.controller.liveHooks.agentEdit(() => (applied = true));
    expect(applied).toBe(true);
    expect(t.socket().sent.filter((message: any) => message.t === "update")).toEqual([]);
  });

  it("shows someone else's agent for a few seconds: its cursor, highlight and glow", async () => {
    const t = await setup();
    t.join({ people: [other], elements: [rect("a")] });
    t.socket().receive({ t: "applied", seq: 4, by: "o1", batch: "b1", agent: AGENT, elements: [{ ...rect("a"), x: 100, width: 20, height: 10, version: 2, versionNonce: 9 }], doc: {} });
    const shown = t.collaborators().get("o1:agent");
    expect(shown).toMatchObject({ username: "Agent (for Other)", pointer: { x: 110, y: 5 }, selectedElementIds: { a: true } });
    expect(t.glows).toEqual([{ ids: ["a"], label: "Agent (for Other)" }]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(t.collaborators().has("o1:agent")).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.collaborators().has("o1:agent")).toBe(false);
    expect(t.collaborators().has("o1")).toBe(true);
  });

  it("its tab leaving takes it along; this tab's own agent is not shown as someone else", async () => {
    const t = await setup();
    t.join({ people: [other], elements: [rect("a")] });
    t.socket().receive({ t: "applied", seq: 4, by: "o1", batch: "b1", agent: AGENT, elements: [{ ...rect("a"), version: 2, versionNonce: 9 }], doc: {} });
    t.socket().receive({ t: "leave", id: "o1" });
    expect(t.collaborators().size).toBe(0);
    t.socket().receive({ t: "applied", seq: 5, by: "me", batch: "b2", agent: { ...AGENT, id: "me:agent" }, elements: [{ ...rect("a"), version: 3, versionNonce: 10 }], doc: {} });
    expect(t.collaborators().size).toBe(0);
    expect(t.glows).toHaveLength(1);
  });
});

describe("found in the local QA (2026-12-11)", () => {
  const reader = { ...other, id: "me", role: "read" };
  const commenter = { ...other, id: "me", role: "comment" };

  it("a comment change goes to the room by itself, without any canvas change (a reply, resolve, reopen)", async () => {
    const t = await setup();
    t.join({ people: [other] });
    await vi.advanceTimersByTimeAsync(600);
    const before = t.socket().updates().length;
    t.commentChange([{ id: "c1", text: "reply" }]);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.socket().updates()).toHaveLength(before + 1);
    expect(t.socket().updates().at(-1).doc).toEqual({ kurviqComments: [{ id: "c1", text: "reply" }] });
    // resolved: goes too
    t.commentChange([{ id: "c1", text: "reply", done: { name: "Me", at: 5 } }]);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.socket().updates()).toHaveLength(before + 2);
  });

  it("a commenter's new thread goes at once (not only when someone joins); a reader's nothing", async () => {
    const t = await setup();
    t.join({ you: commenter });
    t.commentChange([{ id: "c1", text: "note" }]);
    await vi.advanceTimersByTimeAsync(600);
    const [batch] = t.socket().updates();
    expect(batch.elements).toEqual([]);
    expect(batch.doc).toEqual({ kurviqComments: [{ id: "c1", text: "note" }] });
    const r = await setup();
    r.join({ you: reader });
    r.commentChange([{ id: "c2", text: "no" }]);
    await vi.advanceTimersByTimeAsync(600);
    expect(r.socket().updates()).toEqual([]);
  });

  it("the room's comments coming in are not sent back", async () => {
    const t = await setup();
    t.join({ people: [other] });
    await vi.advanceTimersByTimeAsync(600);
    const before = t.socket().updates().length;
    t.socket().receive({ t: "applied", seq: 4, by: "u2", batch: "theirs", elements: [], doc: { kurviqComments: [{ id: "c9", text: "theirs" }] } });
    await vi.advanceTimersByTimeAsync(600);
    expect(t.socket().updates()).toHaveLength(before);
  });

  it("access gone (4403): the session ends and the scene stays on screen read only", async () => {
    for (const you of [undefined, commenter]) {
      const t = await setup();
      t.join(you ? { you } : {});
      t.socket().close(4403, "");
      expect(t.appState.viewModeEnabled).toBe(true);
      expect(t.live.getView().notice).toBe("You no longer have access to this scene");
      expect(t.live.getView().status).toBe("off");
      expect(t.synced).toContainEqual({ refresh: true }); // the controller's listing says so for good (read only)
    }
  });

  it("a reader made an editor: the listing is read again, and the view mode goes once it is no longer read only", async () => {
    const t = await setup();
    t.controller.sync.readOnly = "you have read-only access to this scene";
    t.appState.viewModeEnabled = true; // the read-only bar's
    t.join({ you: reader });
    t.synced.length = 0;
    t.socket().receive({ t: "access", role: "write" });
    expect(t.synced).toContainEqual({ refresh: true });
    expect(t.appState.viewModeEnabled).toBe(true); // still read only for the controller: the bar holds it (and lets go, liveRole.guardedViewMode)
  });

  it("a reader made a commenter, then an editor: view mode, then the full editor", async () => {
    const t = await setup();
    t.controller.sync.readOnly = "you have read-only access to this scene";
    t.appState.viewModeEnabled = true;
    t.join({ you: reader });
    t.socket().receive({ t: "access", role: "comment" });
    t.controller.sync.readOnly = null; // the listing read again: a commenter isn't read only for the controller
    expect(t.appState.viewModeEnabled).toBe(true);
    t.socket().receive({ t: "access", role: "write" });
    expect(t.appState.viewModeEnabled).toBe(false);
  });

  it("started offline: who is signed in is asked again when the network is back, and while it stays unknown", async () => {
    const t = await setup();
    t.connectionState.user = undefined;
    t.connectionState.error = "Kurviq server not reachable";
    t.win.fire("online");
    expect(t.connectionChecks).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(t.connectionChecks).toHaveLength(2);
    t.connectionState.user = { email: "me@example.com" };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.connectionChecks).toHaveLength(2);
  });
});
