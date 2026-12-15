// Live collaboration on Kurviq cloud scenes: the open scene of a cloud space
// joins its room on the Kurviq server (online/server/src/live.ts, through the
// Worker at /api/scenes/<id>/live). Everyone edits at once and sees everyone:
//
//   - local changes go to the room as batches (./liveDoc.ts decides what and
//     how), during a gesture only as previews; the room's changes come back
//     as "applied" and enter the canvas without touching the undo history;
//   - cursors, selections, idle / away and avatars are Excalidraw's own
//     collaborators; clicking an avatar follows that person's viewport;
//   - an agent's edit through this tab (edit_scene) goes as batches marked
//     `agent` (agentEdit); the others see that agent as a collaborator of its
//     own ("Agent (for <name>)", named by the room) with its cursor and a
//     highlight on what it changed, plus the agent glow, for a few seconds;
//   - a reconnect (jittered backoff) says the last seq it has, gets only the
//     gap, and sends its unconfirmed batches again (the room takes each once);
//   - the room's "access" turns the canvas read only, "reload" asks for a
//     reload (an old bundle), a closed scene or lost access ends the session.
//
// While the session owns the open scene, the controller neither pushes nor
// pulls it (scenesController.liveHooks): the room keeps it in step, and the
// controller only learns the confirmed seq (its base) and whether anything
// still waits (its "dirty"). When the session lets go (another scene, the
// scene gone, the connection given up after several failed attempts), the
// controller's whole-scene save resumes from that base: what the room never
// confirmed is merged like an offline edit, so nothing is lost or doubled
// (a batch that did reach the room makes the merge find the same content).
// After a reload, edits the room never confirmed are still "dirty" against
// the base seq: the session starts from that version and sends them as
// batches based on it (per-property rebase in the room). If that version
// can't be read, the session doesn't start: the controller's whole-scene
// merge takes the scene (the canvas is never sent as if it were all new).
//
// Batches leave in the order they were made, one queue per tab: a batch
// whose images are being uploaded holds the ones after it. Batches without
// an answer (a lost connection, a batch the server could not store, a
// reload: they are kept with the scene in IndexedDB) are named in the next
// hello; the room says which it has. Those are confirmed, the rest is
// collected anew from the canvas (LiveDoc.landed / requeue), so a batch is
// never applied twice and a late one never undoes a later edit. Someone's preview is never this tab's content: the
// controller's copy and the browser's saved canvas take the room's version
// of a previewed element instead (ownElements).
//
// The pen (Drive's one-editor lock, ./pen.ts) is never used for cloud scenes.

import { CaptureUpdateAction, restoreElements, viewportCoordsToSceneCoords } from "@excalidraw/excalidraw";
import { del, get, keys, set } from "idb-keyval";

import { scenesController } from "../controller";
import { liveRole, viewOnlyRole } from "./liveRole";
import { commentStore } from "../comments/store";
import { randomNonce } from "../editDiff";
import { fontsOf, registerSceneFonts } from "../fonts";
import { cloudHome } from "../homes/cloud";
import { createStore } from "../externalStore";
import { currentSpace } from "../storage";

import { showAgentChange } from "../agentGlow";

import { agentActivity } from "./agentActivity";
import { checkConnection, connection } from "./drive";
import { LANDED_KNOWN_MS, LiveDoc, applyHeld, flatDoc, foreignCopyFix, heldDraws, heldEdits, heldLeft, previewElements, savedToRestore, sceneWithHeld, startLive, updateMessages } from "./liveDoc";
import { FINAL_CLOSE, LatestEvery, RateBudget, agentPresenceOf, backoff, byIndex, collaboratorsOf, expiredAgents, fadeHighlights, followView, gestureIds, liveUrl, missingFiles, stateMessage, viewportChange, viewportOf } from "./livePresence";

import type { LiveFlush } from "../controller";
import type { HomeLive } from "../homes/types";
import type { HeldEdits, KeptGroup, LiveBatch, LiveDocFields, LiveEl, SavedPending } from "./liveDoc";
import type { AgentState, ChipView, IdleState, PersonState, RoomPerson, RoomPointer, RoomViewport } from "./livePresence";
import type { BinaryFileData, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

/** a cursor move over the canvas, in the window's coordinates */
type PointerMove = { clientX: number; clientY: number; buttons: number };

/** the protocol this bundle speaks (online/server/src/room/room.ts PROTOCOL) */
export const LIVE_PROTOCOL = 1;

const PING_MS = 30_000;
/** no input for this long: idle (greyed for the others) */
const IDLE_MS = 60_000;
/** hidden for this long: the socket closes, and opens again when the tab is shown */
const HIDDEN_CLOSE_MS = 5 * 60_000;
/** batches: alone in the scene every 500 ms, with others every 50 ms */
const SEND_ALONE_MS = 500;
const SEND_TOGETHER_MS = 50;
/** previews (what is being drawn or dragged): at most 20 a second */
const PRESENCE_MS = 50;
/**
 * the cursor: at most 10 a second. Every message costs the room's server a
 * read and a write per tab: at 20 a second, cursors alone were half of its
 * load (load test, specs/2026-12-10-cloud-scenes-progress.md).
 */
const POINTER_MS = 100;
/** viewports and selections: at most 5 a second each (the last one always goes) */
const PRESENCE_SLOW_MS = 200;
/** all presence messages together: 30 a second, 60 at once (the room allows 60 a second with the batches) */
const PRESENCE_PER_SECOND = 30;
const PRESENCE_BURST = 60;
/** images that couldn't be uploaded: tried again this often */
const UPLOAD_RETRY_MS = 5_000;
/**
 * A scene not in the cloud yet while it is open (another device may create
 * it any moment, the controller's listing only looks every minute): looked
 * for again every 3 s for two minutes, then every 30 s.
 */
export const idRecheckMs = (recheck: number) => (recheck < 40 ? 3_000 : 30_000);
/** who is signed in, unknown after a failed check (offline): asked again this often */
const CONNECTION_RECHECK_MS = 15_000;
/** a connection counts as working (its failed attempts forgotten) once it stayed this long */
const HEALTHY_MS = 10_000;
/** where a tab keeps a scene's unanswered batches over a reload (idb-keyval, by the scene's cloud id and the tab) */
const PENDING_PREFIX = (sceneId: string) => `kurviq-live-pending:${sceneId}:`;
/** another tab's kept list counts as left behind (gone) after this long without a write, where Web Locks are missing */
const DEAD_TAB_MS = 120_000;
/** a non-empty kept list is written again this often (its time stays fresh while the tab is open, e.g. offline) */
const SAVED_REFRESH_MS = 30_000;
const TAB_ID_KEY = "kurviq-live-tab";
const TAB_LOCK_PREFIX = "kurviq-live-tab:";
/** the browser's saved canvas (the app's LocalData): which tab wrote it last, at which seq (localStorage) */
const COPY_KEY = "kurviq-live-copy";
/** a scene's stored copy (the controller's stash): which tab wrote it */
const STASH_KEY = (scene: string) => `kurviq-live-stash:${currentSpace}:${scene}`;
/** a closed tab's copy is taken over by one tab (which holds this lock while it is open) */
const ADOPT_LOCK_PREFIX = "kurviq-live-adopt:";
/** what a tab changed while it held another open tab's copy (idb-keyval, by space, scene and tab) */
const HELD_PREFIX = (scene: string) => `kurviq-live-held:${currentSpace}:${scene}:`;
/** a scene whose uncertain edits are being kept as a copy (keepAsCopy): synced by nobody until that is done */
const COPYING_KEY = (scene: string) => `kurviq-live-copying:${currentSpace}:${scene}`;
/** a copy whose writer is unknown (saved before writers were recorded) */
const UNKNOWN_WRITER = "";

/**
 * Who wrote a copy of a scene: the tab, the seq its session was at (null:
 * none), when; id: the cloud scene (UUID) the seq is of (unset: no session,
 * or written before ids were kept).
 */
type CopyRecord = { space?: string; scene?: string; id?: string; tab: string; seq: number | null; at: number; heldBy?: string };

const readRecord = (key: string): CopyRecord | null => {
  try {
    const record = JSON.parse(localStorage.getItem(key) ?? "null");
    return record && typeof record.tab === "string" && typeof record.at === "number" ? { ...record, seq: typeof record.seq === "number" ? record.seq : null } : null;
  } catch {
    return null;
  }
};

const writeRecord = (key: string, record: CopyRecord) => {
  try {
    localStorage.setItem(key, JSON.stringify(record));
  } catch {
    // no record: the next reader takes the copy as its own (as before records)
  }
};

/** the browser's canvas as the page found it (read before this tab saves anything) */
const initialRecord = (() => {
  const record = typeof localStorage === "undefined" ? null : readRecord(COPY_KEY);
  return record?.space === currentSpace && typeof record.scene === "string" ? record : null;
})();

/**
 * The copy the open scene was loaded from: who wrote it and what it held
 * (loaded), whether it is this tab's (mine), and while that is unknown or
 * another open tab's, this tab doesn't write the browser's copy (hold).
 */
type LoadedCopy = {
  name: string;
  /** where its record is kept (COPY_KEY, STASH_KEY) */
  key: string;
  record: CopyRecord | null;
  loaded: Map<string, LiveEl> | null;
  doc: LiveDocFields;
  mine: boolean;
  hold: boolean;
  /** a session started from it: the canvas is this tab's own from now on */
  decided: boolean;
  /** the look at its writer under way */
  deciding?: Promise<boolean>;
  /** this tab's kept edits (HELD_PREFIX) being put on the canvas */
  pending?: Promise<void>;
  /** this tab keeps edits of this scene (deleted once it writes the browser's copy as its own) */
  ownHeld: boolean;
};

/** takes a Web Lock if it is free: its release (held until then, or until the tab is gone), null: another tab holds it */
const takeLock = (name: string) =>
  new Promise<(() => void) | null>((resolve) => {
    const locks = globalThis.navigator?.locks;
    const none = () => {};
    if (!locks) {
      resolve(none);
      return;
    }
    locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(null);
          return undefined;
        }
        return new Promise<void>((release) => resolve(release));
      })
      .catch(() => resolve(none));
  });

/** holds a Web Lock while the tab is open (true), false: another tab holds it */
const holdLock = async (name: string) => !!(await takeLock(name));

/** a lock some tab holds now (false: unknown, no Web Locks) */
const lockHeld = async (name: string) => {
  const { held = [] } = (await globalThis.navigator?.locks?.query?.()) ?? {};
  return held.some((lock) => lock.name === name);
};

/**
 * This tab's id for the batches it keeps: the same after a reload of this
 * tab (sessionStorage), its own for a duplicated tab (whose copy of the id is
 * locked by the original).
 */
const claimTab = async () => {
  let id: string | null = null;
  try {
    id = sessionStorage.getItem(TAB_ID_KEY);
  } catch {
    // no sessionStorage: a new id
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    id ??= crypto.randomUUID();
    const release = await takeLock(TAB_LOCK_PREFIX + id);
    // a closed tab opened again (session restore) whose copy another tab took over: what it left is that tab's, a new id
    if (release && (await lockHeld(ADOPT_LOCK_PREFIX + id))) {
      release();
    } else if (release) {
      break;
    }
    id = null;
  }
  id ??= crypto.randomUUID();
  try {
    sessionStorage.setItem(TAB_ID_KEY, id);
  } catch {
    // kept for this page only
  }
  return id;
};
let tabClaim: Promise<string> | null = null;
/** this tab's id once claimed (null: not yet) */
let tabId: string | null = null;
const thisTab = () =>
  (tabClaim ??= claimTab().then((id) => {
    tabId = id;
    return id;
  }));

/** the ids of the open tabs (their locks); null: unknown (no Web Locks) */
const openTabs = async (): Promise<Set<string> | null> => {
  const locks = globalThis.navigator?.locks;
  if (!locks?.query) {
    return null;
  }
  const { held = [] } = await locks.query();
  return new Set(held.map((lock) => lock.name ?? "").filter((name) => name.startsWith(TAB_LOCK_PREFIX)).map((name) => name.slice(TAB_LOCK_PREFIX.length)));
};
/** closed tabs whose copy a tab took over (their adopt locks; this tab's own included), null: no Web Locks */
const adoptedTabs = async (): Promise<Set<string> | null> => {
  const locks = globalThis.navigator?.locks;
  if (!locks?.query) {
    return null;
  }
  const { held = [] } = await locks.query();
  return new Set(held.map((lock) => lock.name ?? "").filter((name) => name.startsWith(ADOPT_LOCK_PREFIX)).map((name) => name.slice(ADOPT_LOCK_PREFIX.length)));
};
/** the browser's stored keys (idb-keyval), read once for a round of syncs (every listed scene asks) */
let keysRead: { at: number; keys: Promise<string[]> } | null = null;
const storedKeys = () => {
  if (!keysRead || Date.now() - keysRead.at > 2_000) {
    keysRead = { at: Date.now(), keys: keys().then((all) => all.filter((key): key is string => typeof key === "string")) };
  }
  return keysRead.keys;
};

/** whether a tab is open (its lock; without Web Locks: written to lately) */
const aliveCheck = async () => {
  const open = await openTabs();
  return (tab: string, at: number) => (open ? open.has(tab) : Date.now() - at < DEAD_TAB_MS);
};

/**
 * A closed tab's kept edits, taken by one tab at a time (a lock, released
 * after): `take` puts them somewhere and answers what it couldn't put yet
 * (another tab's unsent element): kept while that tab is open, else
 * dropped. true: nothing of it is left (or it was another's to take).
 */
const withHeld = async <T>(key: string, owner: string, alive: (tab: string, at: number) => boolean, take: (held: T) => Promise<HeldEdits | null>) => {
  const held = await get<{ at?: number }>(key);
  if (!held) {
    return true;
  }
  if (alive(owner, Number(held.at ?? 0))) {
    return false;
  }
  const release = await takeLock(`${ADOPT_LOCK_PREFIX}held:${owner}`);
  if (!release) {
    return false;
  }
  try {
    // read again under the lock: another tab may have taken it meanwhile
    const still = await get<T>(key);
    if (!still) {
      return true;
    }
    const left = await take(still);
    if (left && alive(left.writer, Date.now())) {
      await set(key, left);
      return false;
    }
    await del(key);
    return true;
  } catch {
    return false; // offline, or the room moved on meanwhile: the next sync
  } finally {
    release(); // the next list under this tab's id is the next taker's
  }
};

/** kept edits made on this cloud scene (its id): one without an id, or of another scene that had the name, is never put on it */
const sameScene = (held: { sceneId?: string }, id: string | null | undefined) => !!id && held.sceneId === id;

/** this account may draw in a cloud scene as its listing says (false: a commenter or reader, or not known) */
const mayDraw = (name: string) => {
  const role = cloudHome.sceneOf(name)?.role;
  return role === "owner" || role === "write";
};

/** the session may send elements (an editor; a reader or commenter can't: what was kept for the room stays kept) */
const writes = (s: Session) => (s.me?.role ?? "write") === "write" || s.me?.role === "owner";

/** the closed tabs whose copy this tab took over */
const adoptedHere = new Set<string>();
const TOO_LARGE = "Not saved: an element is larger than 1 MB (a smaller image or less text in one element saves it)";
const DOC_TOO_LARGE = "Not saved: the scene's settings, comments and fonts are too large together";
/** a bound group the room refused for good: why, and that it stays here (KeptGroup) */
const KEPT_TAIL = " (the elements bound together stay here, not saved)";
const KEPT_NOTICE = (reason: string) => `Not saved: ${reason || "the server refused this change"}${KEPT_TAIL}`;
/** the chip's notices about what stays here (shown while it does, taken away once it is gone) */
const keptHereNotice = (notice: string | null) => notice === TOO_LARGE || notice === DOC_TOO_LARGE || !!notice?.endsWith(KEPT_TAIL);
/** refused batches remembered for the flush that reports them (the latest only) */
const MAX_REFUSED_KEPT = 200;
const UPLOAD_WAITING = "Not saved yet: an image could not be uploaded, it is tried again";
const LIVE_DOWN = "Not saved yet: the live connection is down, the changes go to the cloud when it is back";
const NOT_CONFIRMED = "Not saved yet: the room has not confirmed the changes yet, they go on in the background";
/** a preview nobody followed up with a change is taken back after this long */
const PREVIEW_TTL_MS = 2_000;
/** failed connection attempts before the controller's whole-scene sync takes over again (about 27 s, livePresence.backoff) */
const GIVE_UP_AFTER = 8;
/** the most unanswered batches a hello names (the room answers for each, online/server/src/live.ts); more: kept as a copy */
const MAX_HELLO_PENDING = 2_000;
/** a copy of uncertain edits that couldn't be stored (keepAsCopy): tried again after this long */
const COPY_RETRY_MS = 30_000;

/** the scene settings that travel with the room's doc (room/core.ts APP_STATE_KEYS, without per-user ones) */
const DOC_KEYS = ["viewBackgroundColor", "gridSize", "gridStep", "gridModeEnabled", "kurviqPresentation", "kurviqPresentationAt"] as const;

export type LiveStatus = ChipView["status"];

/** what the scene's status chip shows (./cloudLiveUI.tsx) */
export type LiveView = ChipView;

export type UserToFollow = { socketId: string; username: string };

/** the room closed the socket: this person's access to the scene is gone */
const NO_ACCESS_CLOSE = 4403;

const OFF: LiveView = { status: "off", others: 0, waiting: 0, readOnly: null, notice: null, reload: false };

const pickDoc = (fields: LiveDocFields): LiveDocFields => {
  const out: LiveDocFields = {};
  for (const key of [...DOC_KEYS, "kurviqComments", "kurviqFonts"]) {
    if (key in fields && fields[key] !== undefined) {
      out[key] = fields[key];
    }
  }
  return out;
};

/** the doc fields that are the editor's appState (null: none) */
const docAppState = (doc: LiveDocFields) => {
  const appState: Record<string, unknown> = {};
  for (const key of DOC_KEYS) {
    if (key in doc) {
      appState[key] = doc[key];
    }
  }
  return Object.keys(appState).length ? appState : null;
};

/**
 * Elements from the room in the editor's form, each on its own: restoring a
 * list also repairs its z-order as a whole (new indices, new versions), and
 * a part of the scene in batch order is no whole: that would turn the room's
 * elements into versions the room never had.
 */
const restored = (elements: unknown): LiveEl[] =>
  Array.isArray(elements) ? elements.flatMap((el) => restoreElements([el], null) as unknown as LiveEl[]) : [];

const waitFor = async (done: () => boolean, ms: number) => {
  const until = Date.now() + ms;
  while (!done() && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 50)); // NOSONAR S9382: polls the room's answer in order on purpose
  }
  return done();
};

class Session {
  readonly live = new LiveDoc({ batchId: () => `l-${crypto.randomUUID()}`, nonce: randomNonce });
  ws: WebSocket | null = null;
  /** init received on the current socket */
  joined = false;
  /** the controller left the scene to this session */
  owned = false;
  closed = false;
  /** connection attempts since the last that got in */
  attempts = 0;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
  pingTimer: ReturnType<typeof setInterval> | undefined;
  healthyTimer: ReturnType<typeof setTimeout> | undefined;
  /** the unanswered batch ids last kept in IndexedDB, and the writes in order */
  persisted = "";
  sendTimer: ReturnType<typeof setTimeout> | undefined;
  previewTimer: ReturnType<typeof setTimeout> | undefined;
  viewportTimer: ReturnType<typeof setTimeout> | undefined;
  selectionTimer: ReturnType<typeof setTimeout> | undefined;
  lastViewportAt = 0;
  lastSelectionAt = 0;
  readonly presence = new RateBudget(PRESENCE_PER_SECOND, PRESENCE_BURST, Date.now());
  /** batches to send, in the order they were made (the first waits for its images) */
  readonly queue: LiveBatch[] = [];
  pumping = false;
  /** images the server doesn't have yet (an upload failed): tried again; their elements wait here meanwhile (unsaved) */
  readonly missingUploads = new Set<string>();
  /** images the server refused for good (too large, over the quota, not an image): their elements stay here, unsaved */
  readonly refusedUploads = new Map<string, string>();
  lastUploadTry = 0;
  me: RoomPerson | null = null;
  readonly people = new Map<string, PersonState>();
  /** agents editing through others' tabs, shown for a few seconds after each change (by agent id) */
  readonly agents = new Map<string, AgentState>();
  /** elements shown as someone's preview: who, and when last */
  readonly previews = new Map<string, { from: string; at: number }>();
  /** images the server has (sent or fetched) */
  readonly serverFiles = new Set<string>();
  readonly fetching = new Set<string>();
  lastSelection = "";
  lastViewport: RoomViewport | null = null;
  /** the state last sent (idle state and whether an agent works here: stateMessage's key) */
  lastState: string | null = null;
  /** the socket closed because the tab was hidden long: it opens again when shown */
  paused = false;
  status: LiveStatus = "connecting";
  notice: string | null = null;
  /** batches the room refused for good, by id: why, and whether taken back (else kept here), until a flush reports them */
  readonly refusedIds = new Map<string, { reason: string; rolledBack: boolean }>();
  /** the batches of agents' edits through this tab no flush has reported yet */
  readonly agentIds = new Set<string>();
  reload = false;

  constructor(
    readonly name: string,
    readonly id: string,
  ) {}

  /** a presence message, within the budget (false: not sent, a later one says it) */
  sendPresence(message: unknown) {
    return this.presence.take(Date.now()) && this.send(message);
  }

  send(message: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
      return true;
    }
    return false;
  }

  /** people in the scene besides this tab (one per account) */
  othersCount() {
    const mine = this.me?.userId ?? this.me?.id;
    const keys = new Set<string>();
    for (const { person } of this.people.values()) {
      const key = person.userId ?? person.id;
      if (person.id !== this.me?.id && key !== mine) {
        keys.add(key);
      }
    }
    return keys.size;
  }

  hasOthers() {
    return [...this.people.keys()].some((id) => id !== this.me?.id);
  }
}

class CloudLive implements HomeLive {
  private api: ExcalidrawImperativeAPI | null = null;
  private session: Session | null = null;
  private starting: string | null = null;
  private started = false;
  private apiUnsubscribe: (() => void) | null = null;
  private followUnsubscribe: (() => void) | null = null;
  private readonly view = createStore<LiveView>(OFF);
  private readonly followStore = createStore<UserToFollow | null>(null);
  private lastInputAt = Date.now();
  private hiddenAt: number | null = null;
  /** this tab's cursor: at most every POINTER_MS, the last move of a burst included */
  private readonly pointer = new LatestEvery<PointerMove>(POINTER_MS, (move) => this.sendPointer(move));
  private lastPreviewAt = 0;
  /** a scene the room closed for good (gone, no access, this bundle too old): not joined again until another scene is open */
  private ended: string | null = null;
  /** after giving up on the room: no new session before this time (the controller's sync works meanwhile) */
  private pausedUntil = 0;
  /** the view mode was switched on here (read-only role) and is switched off again here */
  private lockedView = false;
  /** when this tab last asked who is signed in (learnConnection) */
  private connectionCheckAt = 0;
  /** the open scene's comments as last seen (their key: a change is sent to the room) */
  private commentsKey = "";
  /** scenes handed back to the controller in a row (no base to start from): the next try waits longer */
  private handBacks = 0;
  /** the next look for the open scene's cloud id (idRecheckMs) */
  private recheckTimer: ReturnType<typeof setTimeout> | undefined;
  /** reads and writes of the kept batches, one after another (a session that left, then the next) */
  private saving: Promise<unknown> = Promise.resolve();
  /** scenes whose uncertain edits are being kept as a copy (keepAsCopy, kept over a reload): the controller syncs nothing of them meanwhile */
  private readonly copying = {
    has: (name: string) => readRecord(COPYING_KEY(name)) !== null,
    add: (name: string) => writeRecord(COPYING_KEY(name), { tab: tabId ?? UNKNOWN_WRITER, seq: null, at: Date.now() }),
    delete: (name: string) => localStorage.removeItem(COPYING_KEY(name)),
  };
  /** whether the collaborators last shown had this tab's own agent marker */
  private shownWorking = false;
  /** the open tabs as last looked up (null: no Web Locks) */
  private openCache: Set<string> | null = null;
  private heldSavedAt = 0;
  /** the copy the open scene came from (null: loaded from the cloud, or not a live scene) */
  private copy: LoadedCopy | null = initialRecord
    ? { name: initialRecord.scene!, key: COPY_KEY, record: initialRecord, loaded: null, doc: {}, mine: false, hold: true, decided: false, ownHeld: false }
    : null;

  readonly subscribe = this.view.subscribe;
  readonly getView = this.view.get;
  /** this tab's role in the open cloud scene's room (null: no live session) */
  readonly role = () => this.session?.me?.role ?? null;
  readonly subscribeFollow = this.followStore.subscribe;
  readonly following = this.followStore.get;

  attach(api: ExcalidrawImperativeAPI) {
    if (this.api === api) {
      return;
    }
    this.apiUnsubscribe?.();
    this.followUnsubscribe?.();
    this.api = api;
    this.apiUnsubscribe = api.onChange(() => this.onCanvasChange());
    this.followUnsubscribe = api.onUserFollow((payload) => this.onFollow(payload.action === "FOLLOW" ? payload.userToFollow : null));
    if (!this.started) {
      this.started = true;
      scenesController.liveHooks = {
        owns: (name) => !!this.session && this.session.name === name && this.session.owned,
        flush: (name) => this.flush(name),
        own: this.ownElements,
        loaded: (name, from) => this.loaded(name, from),
        stashed: (name) => this.stashed(name),
        holds: (name) => this.holds(name),
        stashing: (name) => this.stashing(name),
        settle: (name) => this.settle(name),
        agentEdit: this.agentEdit,
        agentLive: (name) => this.agentLive(name),
      };
      scenesController.subscribe(() => this.follow());
      connection.subscribe(() => this.follow());
      commentStore.subscribe(this.onCommentsChange);
      agentActivity.subscribe(this.onAgentWork);
      window.addEventListener("pointermove", this.onPointerMove, { passive: true });
      document.addEventListener("pointerleave", this.onPointerLeave);
      document.addEventListener("visibilitychange", this.onVisibility);
      window.addEventListener("online", this.onOnline);
      for (const type of ["pointerdown", "keydown", "wheel"]) {
        window.addEventListener(type, this.onInput, { capture: true, passive: true });
      }
      window.setInterval(() => this.tick(), 1_000);
    }
    this.follow();
  }

  // ---------------------------------------------------------------------------
  // following the open scene
  // ---------------------------------------------------------------------------

  /** the open scene, if it is a cloud scene and this tab may reach the cloud */
  private target() {
    const { current } = scenesController.getState();
    if (!this.api || current === null || scenesController.homeOf(current).capabilities.presence !== "live" || !connection.remoteActive()) {
      return null;
    }
    return current;
  }

  private follow() {
    const name = this.target();
    if (name !== this.ended) {
      // the ended session's word ("moved to the trash") was about that scene: not about one kept here now, or another
      if (this.ended !== null && !this.session && this.view.get().notice) {
        this.setView({ ...this.view.get(), notice: null });
      }
      this.ended = null;
    }
    const s = this.session;
    if (s?.name === name && !s.closed) {
      return;
    }
    if (s) {
      this.leave(s);
    }
    if (name && this.starting !== name && name !== this.ended && Date.now() >= this.pausedUntil) {
      void this.start(name);
    }
  }

  private async start(name: string, recheck = 0) {
    this.starting = name;
    try {
      const id = await cloudHome.idOf(name).catch(() => undefined); // undefined: not known (offline)
      if (id === null && this.copy?.name === name && !this.copy.pending) {
        this.copy.hold = false; // not in the cloud: no session sorts the copy out, the controller syncs it as before
      }
      if (!id && this.target() === name) {
        // not in the cloud (yet): created on another device a moment ago, or by this tab's controller soon
        clearTimeout(this.recheckTimer); // one look-up waits at a time
        this.recheckTimer = setTimeout(() => {
          if (this.target() === name && !this.session && this.starting !== name) {
            void this.start(name, recheck + 1);
          }
        }, idRecheckMs(recheck));
      }
      if (!id || this.target() !== name || this.session) {
        return; // the controller's next change brings this back
      }
      const s = new Session(name, id);
      this.session = s;
      this.publish();
      const took = await scenesController.liveTakeOver(name, () => {
        s.owned = true;
      });
      if (!took || s.closed) {
        this.leave(s);
        return;
      }
      const started = await this.startFrom(s, took);
      if (!this.current(s)) {
        // left meanwhile (another scene opened): its startup changes nothing more
        if (this.session === s) {
          this.leave(s);
        }
        return;
      }
      if (started === "gone") {
        this.keepAsCopy(s); // the version its unanswered batches were based on is gone: never merged without it
        return;
      }
      if (!started) {
        this.handBack(s);
        return;
      }
      this.handBacks = 0;
      this.connect(s);
    } finally {
      this.starting = null;
    }
  }

  /**
   * The version the canvas is based on: the room's elements at that seq
   * (loaded when the canvas changed since); false: none. A canvas loaded from
   * the browser's copy is this tab's only if this tab wrote it (a reload), or
   * its writer is closed and this tab takes it over: then what it differs in
   * is sent, against the seq its writer was at. Another open tab's copy: the
   * room's version of what it differs in (that tab sends its work itself),
   * only what was changed here since is this tab's.
   */
  private async startFrom(s: Session, took: { base: string | null; dirty: boolean }) {
    const api = this.api!;
    await (this.copy?.name === s.name ? this.copy.pending : undefined);
    const copy = this.copy?.name === s.name && !this.copy.decided ? this.copy : null;
    const mine = !copy || (await this.decideCopy(copy));
    let from = took;
    let latest: { json: string; version: string } | null = null;
    if (!mine) {
      // the room's latest version: what landed since the copy was written stays (only unsent work gives way)
      latest = await cloudHome.load(s.name).catch(() => null);
      from = { base: latest?.version ?? null, dirty: true };
    } else if (copy?.record?.seq != null && took.dirty && took.base !== null && (copy.record.id ?? s.id) === s.id) {
      // (only a copy of this scene: a seq of another one under the same name is no base here)
      from = { base: String(copy.record.seq), dirty: true };
    }
    const now = { elements: api.getSceneElementsIncludingDeleted() as unknown as LiveEl[], doc: this.docNow() };
    let base: { elements: LiveEl[]; doc: LiveDocFields } = { elements: [], doc: {} };
    let gone = false;
    const started = await startLive(s.live, from, now, async (seq) => {
      try {
        const json = latest?.version === String(seq) ? latest.json : (await cloudHome.load(s.name, String(seq))).json;
        const data = JSON.parse(json);
        base = { elements: restored(data.elements), doc: pickDoc(flatDoc(data)) };
        return base;
      } catch (error) {
        gone = (error as { status?: number }).status === 404;
        throw error;
      }
    });
    if (!started && gone && (await this.hasSaved(s))) {
      return "gone" as const; // pruned from the history while batches based on it wait for an answer
    }
    // the images the version started from uses are the server's (a save of it carried them); any other is uploaded first
    for (const fileId of missingFiles(from.dirty ? base.elements : now.elements, () => false)) {
      s.serverFiles.add(fileId);
    }
    if (started && this.current(s)) {
      await this.afterStart(s, { copy, mine, base: from.base, from: base, now });
    }
    return started;
  }

  /** the session is still the one of the open scene (an await may have outlived it: another scene opened meanwhile) */
  private current(s: Session) {
    return !s.closed && this.session === s && this.api?.getAppState().name === s.name;
  }

  /** a session started: the kept batches, another tab's copy sorted out, closed tabs' kept edits; the canvas is this tab's now */
  private async afterStart(
    s: Session,
    { copy, mine, base, from, now }: { copy: LoadedCopy | null; mine: boolean; base: string | null; from: { elements: LiveEl[]; doc: LiveDocFields }; now: { elements: LiveEl[]; doc: LiveDocFields } },
  ) {
    const api = this.api!;
    // sent before a reload (of this tab, or of a tab that is gone) without an answer: the hello asks the room which it has
    const saved = await this.takeSaved(s, base, !mine);
    if (!this.current(s)) {
      return; // the canvas shows another scene now: nothing of this one goes onto it
    }
    if (copy && !mine) {
      const loaded = copy.loaded ?? new Map(now.elements.map((el) => [el.id, el]));
      const fix = foreignCopyFix(api.getSceneElementsIncludingDeleted() as unknown as LiveEl[], loaded, from, { now: this.docNow(), loaded: copy.loaded ? copy.doc : now.doc });
      this.putElements(fix.elements, docAppState(fix.doc), fix.remove);
    }
    if (saved.batches.length || saved.kept.length) {
      s.live.restore(saved.batches, saved.kept);
    }
    this.persist(s);
    if (copy) {
      copy.decided = true;
      copy.mine = true;
      copy.hold = false;
    }
  }

  /** closed tabs' kept edits of this scene onto the canvas (one tab takes each), and deleted */
  private takeHeld(name: string): Promise<void> {
    const run = this.saving.then(async () => {
      try {
        const tab = await thisTab();
        const prefix = HELD_PREFIX(name);
        const owners = (await keys()).filter((key): key is string => typeof key === "string" && key.startsWith(prefix)).map((key) => key.slice(prefix.length));
        const alive = await aliveCheck();
        for (const owner of owners.filter((owner) => owner !== tab)) {
          await withHeld(prefix + owner, owner, alive, async (still: HeldEdits & { batch?: string }) => { // NOSONAR S9382: one at a time on purpose
            if (still.batch) {
              // a save of it was sent before (its answer may be lost): under the same change id, stored once
              return this.saveHeldWhole(name, prefix + owner, still);
            }
            if (!sameScene(still, this.session?.name === name ? this.session.id : null) || !this.putHeld(name, still)) {
              throw new Error("not this scene, or not open here any more"); // kept
            }
            return heldLeft(this.canvasLookup(), still);
          });
        }
      } catch {
        // left for the next start
      }
    });
    this.saving = run;
    return run;
  }

  /**
   * Before the controller syncs a scene: closed tabs' kept edits go to the
   * room without the scene being opened (on its latest version: a whole save
   * against that version; the open scene's session takes them onto its
   * canvas instead), and a stash a closed holding tab left is sorted out
   * once its writer is closed too: "drop" if the writer's work went on in
   * the browser's copy (the stash is an old state of it), else it stays for
   * a session only (never merged by the controller).
   */
  private async settle(name: string): Promise<"drop" | null> {
    if (!this.isLive(name)) {
      return null;
    }
    if (this.api?.getAppState().name === name) {
      const s = this.session;
      if (s?.name === name && s.joined && !s.closed && writes(s)) {
        await this.takeHeld(name); // the session sends them
      }
      return null;
    }
    try {
      const alive = await aliveCheck();
      if (!(await this.sendHeld(name, alive))) {
        return null;
      }
      const record = readRecord(STASH_KEY(name));
      if (record?.heldBy === undefined || alive(record.heldBy, record.at) || alive(record.tab, record.at)) {
        return null;
      }
      const copy = readRecord(COPY_KEY);
      if (copy?.space === currentSpace && copy.scene === name && copy.tab === record.tab && copy.at > record.at) {
        localStorage.removeItem(STASH_KEY(name));
        return "drop";
      }
      // else it stays for a session only (holds): whether the writer's later work went through can't be told here,
      // and the controller's merge against its newest base would put the stash's older values back over it
    } catch {
      // the next sync tries again
    }
    return null;
  }

  /** closed tabs' kept edits of a scene not open here: on the room's latest version, saved (one tab takes each); false: some are left */
  private async sendHeld(name: string, alive: (tab: string, at: number) => boolean): Promise<boolean> {
    const prefix = HELD_PREFIX(name);
    const owners = (await storedKeys()).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
    let done = true;
    for (const owner of owners) {
      // drawing changes need drawing access (a commenter's save would take only the comments): kept for a tab that has it
      const taken = await withHeld(prefix + owner, owner, alive, (still: HeldEdits & { batch?: string }) => this.saveHeldWhole(name, prefix + owner, still, mayDraw(name))); // NOSONAR S9382: one at a time on purpose
      done &&= taken;
    }
    return done;
  }

  /**
   * Kept edits on the room's latest version, saved whole against it under one
   * change id for good (kept with the edits): sent again after a lost answer,
   * or when the tab closed before deleting them, the room stores it once.
   * What can't be put yet (another tab's unsent element). Throws (the edits
   * stay kept) when they were made on another scene than the one with this
   * name now (or which one isn't known), when they hold drawing changes
   * (elements, settings, fonts) and this account can't draw (`draws`
   * false), or the room didn't confirm taking them: it discarded the drawing
   * changes (a commenter's save: `drawingIgnored`), or nothing changed (a
   * change id it knows is no proof they are in: they are not, the scene was
   * just read without them).
   */
  private async saveHeldWhole(name: string, key: string, still: HeldEdits & { batch?: string }, draws = true) {
    if (!draws && heldDraws(still)) {
      throw new Error("no drawing access");
    }
    if (!sameScene(still, await cloudHome.idOf(name))) {
      throw new Error("made on another scene");
    }
    if (!still.batch) {
      still.batch = `held-${crypto.randomUUID()}`;
      await set(key, still);
    }
    const latest = await cloudHome.load(name);
    const put = sceneWithHeld(latest.json, still);
    if (put.changed) {
      const saved = await cloudHome.saveOnce(name, put.json, latest.version, still.batch);
      if (saved.drawingIgnored || (!saved.changed && heldDraws(still))) {
        throw new Error("not accepted");
      }
    }
    return put.left;
  }

  /** kept edits onto the canvas of the open scene `name`: its elements, settings, comments and fonts (false: not open) */
  private putHeld(name: string, held: unknown) {
    const api = this.api;
    if (api?.getAppState().name !== name) {
      return false;
    }
    const put = applyHeld(this.canvasLookup(), held, this.docNow());
    const appState = docAppState(put.doc);
    if (put.elements.length || appState) {
      this.putElements(put.elements, appState);
    }
    if (Array.isArray(put.doc.kurviqFonts)) {
      registerSceneFonts({ kurviqFonts: put.doc.kurviqFonts }).catch(() => {});
    }
    if (Array.isArray(put.doc.kurviqComments)) {
      commentStore.load(put.doc.kurviqComments); // its listeners send them (onCommentsChange)
    }
    return true;
  }

  /** this tab's edits of the open scene since it was loaded from another open tab's copy: kept in the browser */
  private saveHeld(copy: LoadedCopy) {
    const api = this.api;
    if (api?.getAppState().name !== copy.name || !copy.loaded) {
      return;
    }
    const edits = heldEdits(api.getSceneElementsIncludingDeleted() as unknown as LiveEl[], copy.loaded, { now: this.docNow(), loaded: copy.doc });
    const sceneId = copy.record?.id ?? cloudHome.idFor?.(copy.name);
    const held: HeldEdits = { writer: copy.record?.tab ?? UNKNOWN_WRITER, at: Date.now(), ...(sceneId ? { sceneId } : {}), ...edits };
    copy.ownHeld = true;
    this.saving = this.saving.then(async () => set(HELD_PREFIX(copy.name) + (await thisTab()), held)).catch(() => {});
  }

  /** this tab's kept edits of a scene are void: it writes the browser's copy as its own again */
  private dropHeld(copy: LoadedCopy) {
    copy.ownHeld = false;
    this.saving = this.saving.then(async () => del(HELD_PREFIX(copy.name) + (await thisTab()))).catch(() => {});
  }

  /**
   * This tab's kept edits of the scene just loaded (a reload of it, a switch
   * back). Comments only, of this scene (its id): onto the canvas. Drawing
   * changes (elements, settings, fonts), or edits of another scene that had
   * this name: kept apart under a key no tab has (`~kept`), never put here,
   * where this tab's next copy would drop them. The open scene's session
   * takes them once the room said this account may draw (takeHeld, after the
   * init), a tab that can draw takes them otherwise (sendHeld).
   */
  private restoreHeld(copy: LoadedCopy): Promise<void> {
    const run = this.saving.then(async () => {
      try {
        const key = HELD_PREFIX(copy.name) + (await thisTab());
        const held = await get<HeldEdits>(key);
        if (!held) {
          return;
        }
        const id = await cloudHome.idOf(copy.name).catch(() => undefined);
        if (heldDraws(held) || !sameScene(held, id)) {
          await set(`${key}~kept-${crypto.randomUUID()}`, held);
          await del(key);
          return;
        }
        copy.ownHeld = true;
        this.putHeld(copy.name, held);
      } catch {
        // nothing kept
      }
    });
    this.saving = run;
    return run.finally(() => (copy.pending = undefined));
  }

  /**
   * Nothing is synced from here for this scene: the open one while it holds
   * another open tab's copy, another one whose stored copy (stash) is
   * another open tab's.
   */
  private holds(name: string) {
    if (this.copying.has(name)) {
      return true; // its edits are being kept as a copy (keepAsCopy): never merged meanwhile
    }
    const copy = this.copy;
    if (copy?.name === name) {
      return copy.hold || !!copy.pending;
    }
    const record = readRecord(STASH_KEY(name));
    if (record?.heldBy !== undefined) {
      return true; // a stash a holding tab wrote: synced only by a session (the holder's edits are kept apart)
    }
    if (!record || record.tab === tabId || record.tab === UNKNOWN_WRITER) {
      return false;
    }
    return this.openCache ? this.openCache.has(record.tab) : Date.now() - record.at < DEAD_TAB_MS;
  }

  /**
   * The open scene is stored (the controller's stash, e.g. a switch to
   * another scene): while it holds another open tab's copy, the stash is that
   * copy (under its writer's record) and this tab's edits are kept apart.
   * null: the canvas as it is.
   */
  private stashing(name: string): { elements: LiveEl[]; doc: LiveDocFields } | null {
    const copy = this.copy;
    if (copy?.name !== name || !copy.hold || !copy.loaded) {
      return null;
    }
    this.saveHeld(copy);
    return { elements: [...copy.loaded.values()], doc: { ...copy.doc } };
  }

  /**
   * The open scene was loaded (from = "browser": the browser's saved canvas,
   * "stash": the scene's stored copy, null: from the cloud): who wrote that
   * copy and what it held, for the session's start.
   */
  private loaded(name: string | null, from: "browser" | "stash" | null) {
    const api = this.api;
    let record: CopyRecord | null = null;
    if (from === "browser") {
      record = initialRecord?.scene === name ? initialRecord : null;
    } else if (from === "stash" && name !== null) {
      record = readRecord(STASH_KEY(name));
    }
    if (!api || name === null || !this.isLive(name)) {
      this.copy = null;
      return;
    }
    if (from !== null && !record) {
      record = { tab: UNKNOWN_WRITER, seq: null, at: 0 }; // saved before writers were recorded
    }
    const loaded = new Map((api.getSceneElementsIncludingDeleted() as unknown as LiveEl[]).map((el) => [el.id, { ...el }]));
    const copy: LoadedCopy = { name, key: from === "browser" ? COPY_KEY : STASH_KEY(name), record, loaded, doc: this.docNow(), mine: !record, hold: !!record, decided: false, ownHeld: false };
    this.copy = copy;
    copy.pending = this.restoreHeld(copy);
    void this.decideCopy(copy);
  }

  /** the open scene's copy is this tab's (a reload of it, or taken over from a closed tab): false while another open tab's */
  private decideCopy(copy: LoadedCopy): Promise<boolean> {
    if (copy.mine || !copy.record) {
      copy.mine = true;
      copy.hold = false;
      return Promise.resolve(true);
    }
    copy.deciding ??= (async () => {
      try {
        const tab = await thisTab();
        const writer = copy.record!.tab;
        const open = await openTabs();
        if (copy.record!.heldBy !== undefined && writer !== tab) {
          copy.mine = false; // a stash a holding tab wrote: the room's version of what it differs in
          copy.hold = true;
          return false;
        }
        if (writer === UNKNOWN_WRITER) {
          // whose it is isn't known: this tab's only while no other tab is open
          copy.mine = !open || [...open].every((other) => other === tab);
          copy.hold = !copy.mine;
          return copy.mine;
        }
        const alive = open ? open.has(writer) : Date.now() - copy.record!.at < DEAD_TAB_MS;
        // a closed tab's copy: one tab takes it over (the others leave it to that one), and only while
        // the browser's copy is still that tab's (written since: someone took it over and passed it on)
        const current = readRecord(copy.key)?.tab === writer;
        copy.mine = writer === tab || (!alive && current && (await holdLock(ADOPT_LOCK_PREFIX + writer)));
        if (copy.mine && writer !== tab) {
          adoptedHere.add(writer);
        }
      } catch {
        copy.mine = false;
      }
      copy.hold = !copy.mine;
      return copy.mine;
    })().finally(() => (copy.deciding = undefined));
    return copy.deciding;
  }

  /** the open scene was stored (the controller's stash): written by this tab, at its session's seq */
  private stashed(name: string) {
    const copy = this.copy;
    if (copy?.name === name && copy.hold) {
      // the stash is the copy this tab holds: under its writer's record
      // (written by a tab holding it: never taken over, its writer's work went on in the browser's copy)
      if (copy.record) {
        writeRecord(STASH_KEY(name), { ...copy.record, heldBy: tabId ?? UNKNOWN_WRITER });
      }
    } else if (tabId) {
      writeRecord(STASH_KEY(name), { tab: tabId, seq: this.seqOf(name), ...this.sceneIdOf(name), at: Date.now() });
    }
  }

  /** the open session's scene id, for a copy record (none: no session of this scene) */
  private sceneIdOf(name: string | null) {
    const s = this.session;
    return s?.name === name && !s.closed ? { id: s.id } : {};
  }

  private seqOf(name: string) {
    const s = this.session;
    return s?.name === name && !s.closed ? s.live.seq : null;
  }

  /**
   * The browser saves its canvas now (the app's LocalData): with who wrote
   * it. Not while this tab holds another open tab's copy of a live scene (its
   * unsent work would look like this tab's after a reload), nor before this
   * tab knows its id.
   */
  readonly copyWrite = (appState: { name?: string | null } | null | undefined): boolean => {
    const name = appState?.name ?? null;
    const copy = this.copy?.name === name ? this.copy : null;
    if (copy && (copy.hold || copy.pending)) {
      if (copy.hold && !copy.pending) {
        this.saveHeld(copy); // this tab's edits, kept apart from the copy it holds
      }
      return false;
    }
    if (!tabId) {
      void thisTab();
      return !this.isLive(name);
    }
    writeRecord(COPY_KEY, { space: currentSpace, scene: name ?? undefined, tab: tabId, seq: name === null ? null : this.seqOf(name), ...this.sceneIdOf(name), at: Date.now() });
    if (copy?.ownHeld) {
      this.dropHeld(copy); // in the browser's copy from now on
    }
    return true;
  };

  private isLive(name: string | null) {
    try {
      return name !== null && scenesController.homeOf(name).capabilities.presence === "live";
    } catch {
      return false;
    }
  }

  /** the kept unanswered batches this session takes over (savedToRestore); the others' stale lists are deleted. onlyOwn: this tab's only */
  private takeSaved(s: Session, base: string | null, onlyOwn = false): Promise<{ batches: LiveBatch[]; kept: KeptGroup[] }> {
    const run = this.saving.then(() => this.readSaved(s, base, onlyOwn));
    this.saving = run;
    return run;
  }

  private async readSaved(s: Session, base: string | null, onlyOwn: boolean): Promise<{ batches: LiveBatch[]; kept: KeptGroup[] }> {
    try {
      const tab = await thisTab();
      const prefix = PENDING_PREFIX(s.id);
      const kept = (await keys()).filter((key): key is string => typeof key === "string" && key.startsWith(prefix));
      const entries = await Promise.all(kept.map(async (key) => [key.slice(prefix.length), await get<unknown>(key)] as const));
      const open = await openTabs();
      const adopted = await adoptedTabs();
      const now = Date.now();
      if (s.closed) {
        return { batches: [], kept: [] }; // left meanwhile: the kept lists stay for the scene's next session
      }
      const { batches, kept: keptGroups, drop } = savedToRestore(entries, {
        tab,
        base,
        now,
        // a closed tab whose copy another tab took over: its list goes with that copy
        alive: (owner, saved) => onlyOwn || (open ? open.has(owner) || (!!adopted?.has(owner) && !adoptedHere.has(owner)) : now - Number((saved as SavedPending | undefined)?.at ?? 0) < DEAD_TAB_MS),
      });
      await Promise.all(drop.map((owner) => del(prefix + owner)));
      return { batches, kept: keptGroups };
    } catch {
      return { batches: [], kept: [] };
    }
  }

  /** batches are kept for this scene (unanswered, from this tab or a closed one) */
  private async hasSaved(s: Session) {
    try {
      const prefix = PENDING_PREFIX(s.id);
      return (await keys()).some((key) => typeof key === "string" && key.startsWith(prefix));
    } catch {
      return false;
    }
  }

  /**
   * The unanswered batches this tab keeps (a reload asks the room about
   * them), with the seq they wait on, and the groups the room refused that
   * stay here: written in order.
   */
  private persist(s: Session) {
    const ids = s.live.pendingIds();
    const kept = s.live.kept.map((group) => group.ids[0]);
    const mark = ids.length || kept.length ? `${ids.join(",")}|${kept.join(",")}@${s.live.seq}@${Math.floor(Date.now() / SAVED_REFRESH_MS)}` : "";
    if (mark === s.persisted) {
      return;
    }
    s.persisted = mark;
    this.writeSaved(s, mark ? { seq: s.live.seq, at: Date.now(), batches: s.live.inflight.slice(), ...(kept.length ? { kept: s.live.kept.map((group) => ({ ...group })) } : {}) } : null);
  }

  private writeSaved(s: Session, saved: SavedPending | null) {
    this.saving = this.saving
      .then(async () => {
        const key = PENDING_PREFIX(s.id) + (await thisTab());
        await (saved ? set(key, saved) : del(key));
      })
      .catch(() => {});
  }

  /**
   * No version to start from (never synced here, or its base can't be read):
   * the controller's whole-scene merge takes the scene, a session follows
   * once it has synced it.
   */
  private handBack(s: Session) {
    this.leave(s);
    const wait = Math.min(30_000, 1_000 * 2 ** this.handBacks);
    this.handBacks += 1;
    this.pausedUntil = Date.now() + 60_000; // until the controller's sync is done
    void scenesController
      .syncNow({ refresh: true })
      .catch(() => {})
      .finally(() => {
        // once synced the controller has a base: a session follows soon (later each time it doesn't work)
        this.pausedUntil = Date.now() + wait;
        setTimeout(() => this.follow(), wait + 50);
      });
  }

  /** keepPending: the kept list stays (its batches' outcome is unknown: keepAsCopy deletes it once the copy is made) */
  private leave(s: Session, keepPending = false) {
    s.closed = true;
    s.owned = false;
    // the scene goes back to the controller, whose whole-scene merge saves what waits: the kept list is void
    s.persisted = "";
    if (!keepPending) {
      this.writeSaved(s, null);
    }
    clearTimeout(s.retryTimer);
    clearTimeout(s.sendTimer);
    clearTimeout(s.previewTimer);
    clearTimeout(s.viewportTimer);
    clearTimeout(s.selectionTimer);
    clearTimeout(s.healthyTimer);
    clearInterval(s.pingTimer);
    this.dropPreviews(s, true);
    s.ws?.close(1000, "left");
    s.ws = null;
    if (this.session === s) {
      this.session = null;
    }
    this.unlockView();
    this.followStore.set(null);
    this.api?.updateScene({ collaborators: new Map(), captureUpdate: CaptureUpdateAction.NEVER });
    this.publish();
  }

  // ---------------------------------------------------------------------------
  // the socket
  // ---------------------------------------------------------------------------

  private connect(s: Session) {
    if (s.closed || s.paused) {
      return;
    }
    s.joined = false;
    s.status = s.attempts ? "reconnecting" : "connecting";
    this.publish();
    let ws: WebSocket;
    try {
      ws = new WebSocket(liveUrl(location, s.id));
    } catch {
      this.retry(s);
      return;
    }
    s.ws = ws;
    ws.onopen = () => {
      // the batches without an answer: the room says which of them it has
      ws.send(JSON.stringify({ t: "hello", v: LIVE_PROTOCOL, ...(s.live.seq === null ? {} : { seq: s.live.seq }), pending: s.live.pendingIds().slice(0, MAX_HELLO_PENDING) }));
    };
    ws.onmessage = (event) => {
      if (s.ws === ws) {
        this.onMessage(s, event.data);
      }
    };
    ws.onclose = (event) => {
      if (s.ws === ws) {
        this.onClosed(s, event.code, event.reason);
      }
    };
  }

  private onClosed(s: Session, code: number, reason: string) {
    s.ws = null;
    s.joined = false;
    clearInterval(s.pingTimer);
    clearTimeout(s.healthyTimer);
    this.dropPreviews(s, true);
    s.people.clear();
    this.showCollaborators(s);
    const final = FINAL_CLOSE.get(code);
    if (final && !s.closed) {
      s.notice = reason || final;
      s.reload = code === 4426 || s.reload;
      this.ended = s.name;
      this.leave(s);
      if (code === NO_ACCESS_CLOSE) {
        this.lockLostScene(s);
      }
      this.view.set({ ...OFF, notice: s.notice, reload: s.reload });
      // the controller's whole-scene sync takes over: what the room didn't confirm is still "dirty" there
      void scenesController.syncNow({ refresh: true }).catch(() => {});
      return;
    }
    if (!s.closed && !s.paused) {
      this.retry(s);
    }
  }

  private retry(s: Session) {
    s.attempts += 1;
    s.status = navigator.onLine === false ? "offline" : "reconnecting";
    this.publish();
    if (s.attempts >= GIVE_UP_AFTER && s.owned) {
      // the room can't be reached: the controller's sync resumes (it merges when the cloud is back), a new session later
      this.pausedUntil = Date.now() + 30_000;
      this.leave(s);
      void scenesController.syncNow({ refresh: true }).catch(() => {});
      setTimeout(() => this.follow(), 30_500);
      return;
    }
    clearTimeout(s.retryTimer);
    s.retryTimer = setTimeout(() => this.connect(s), backoff(s.attempts));
  }

  private readonly onOnline = () => {
    this.learnConnection(true);
    const s = this.session;
    if (s && !s.ws && !s.closed && !s.paused) {
      clearTimeout(s.retryTimer);
      this.connect(s);
    } else if (!s) {
      this.pausedUntil = 0; // back online: try the room again now
      this.follow();
    }
  };

  private onMessage(s: Session, data: unknown) {
    let message: any;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    switch (message?.t) {
      case "init":
        this.onInit(s, message);
        break;
      case "applied":
        this.onApplied(s, message);
        break;
      case "ack":
        this.show(s, s.live.acked(String(message.batch), this.canvasLookup(s)));
        this.persist(s);
        this.adopt(s);
        break;
      case "refused":
        this.onRefused(s, message);
        break;
      case "presence":
        this.onPresence(s, message.updates);
        break;
      case "join":
        this.onJoin(s, message.person);
        break;
      case "leave":
        this.onLeave(s, String(message.id));
        break;
      case "access":
        this.onAccess(s, message.role ?? null);
        break;
      case "reload":
        s.reload = true;
        s.notice = message.reason ?? "Kurviq was updated";
        this.publish();
        break;
      default:
        break; // pong, unknown
    }
  }

  private onInit(s: Session, message: any) {
    s.me = message.you ?? null;
    s.people.clear();
    s.agents.clear();
    for (const person of (message.people ?? []) as RoomPerson[]) {
      s.people.set(person.id, { person });
    }
    if (s.me) {
      s.people.set(s.me.id, { person: s.me });
    }
    // the failed attempts are forgotten only once the connection works for a while (a socket the
    // server closes right after the init, e.g. a message too large, must not retry forever)
    clearTimeout(s.healthyTimer);
    s.healthyTimer = setTimeout(() => (s.attempts = 0), HEALTHY_MS);
    s.joined = true;
    s.status = "live";
    s.notice = null;
    this.setRole(s, s.me?.role ?? "write");
    // the batches the room has are confirmed; the rest never arrived: collected anew below, with the latest values
    s.queue.length = 0;
    this.localDoc(s);
    const canvas = this.canvasLookup(s);
    const startSeq = s.live.seq;
    // the room answered for the first MAX_HELLO_PENDING only: whether it has the others can't be told
    const unknown = s.live.pendingIds().length > MAX_HELLO_PENDING;
    const landed = s.live.landed(Array.isArray(message.landed) ? message.landed.map(String) : [], canvas);
    if (unknown || s.live.sentBefore(Date.now() - LANDED_KNOWN_MS).length) {
      this.keepAsCopy(s);
      return;
    }
    this.copying.delete(s.name); // every unanswered batch has its answer now
    if (!writes(s)) {
      this.keepUnsent(s, startSeq);
    }
    s.live.requeue(canvas);
    this.show(s, s.live.receive(Number(message.seq), restored(message.elements), this.roomFields(message.doc), this.canvasLookup(s), null, landed));
    clearInterval(s.pingTimer);
    s.pingTimer = setInterval(() => s.send({ t: "ping" }), PING_MS);
    s.lastSelection = "";
    s.lastViewport = null;
    s.lastState = null;
    this.sendPresence(s);
    this.showCollaborators(s);
    this.collectNow(s);
    this.adopt(s);
    // what closed tabs changed while they held a copy: theirs, sent from here (onto the room's elements, now on the canvas);
    // a reader or commenter can't send their elements: they stay kept for a tab that can
    if (writes(s)) {
      void this.takeHeld(s.name).then(() => this.collectNow(s));
    }
  }

  /**
   * Batches whose outcome the room can't tell (sent so long ago that it no
   * longer knows, more than a hello asks about, or the version they were
   * based on is gone): sent again they could undo a newer edit of someone
   * else. The canvas is kept as a copy of its own ("<name> (conflict …)"),
   * the scene takes the room's version, a new session follows. Until the
   * copy is stored and the scene took the room's version, the kept list
   * (what marks those edits as uncertain) stays and nothing of the scene is
   * synced (holds); a failure is said and tried again.
   */
  private keepAsCopy(s: Session) {
    this.leave(s, true);
    this.copying.add(s.name);
    this.pausedUntil = Number.MAX_SAFE_INTEGER;
    scenesController.keepBoth(s.name).then(
      () => {
        this.writeSaved(s, null);
        this.copying.delete(s.name);
        this.pausedUntil = 0;
        this.follow();
      },
      (error: unknown) => {
        const why = error instanceof Error ? error.message : String(error);
        this.view.set({ ...OFF, notice: `Not saved: your version is kept here until it is stored as a copy (${why}); tried again` });
        setTimeout(() => this.keepAsCopy(s), COPY_RETRY_MS);
      },
    );
  }

  /**
   * Kept unanswered batches with elements (this tab's before a reload, or a
   * closed tab's) that this tab can't send any more (its role is read or
   * comment now): kept again for a tab that can (one that starts from the
   * same version takes them over), never dropped here.
   */
  private keepUnsent(s: Session, seq: number | null) {
    const batches = s.live.inflight.filter((batch) => batch.elements.length);
    if (batches.length) {
      this.saving = this.saving
        .then(async () => set(`${PENDING_PREFIX(s.id)}${await thisTab()}~kept`, { seq, at: Date.now(), batches } satisfies SavedPending))
        .catch(() => {});
    }
  }

  private onApplied(s: Session, message: any) {
    const elements = restored(message.elements);
    for (const el of elements) {
      s.previews.delete(el.id);
    }
    const agent = agentPresenceOf(message, s.me?.id ?? null, Date.now());
    const before = agent ? this.copiesOf(elements) : null;
    this.localDoc(s);
    this.show(s, s.live.receive(Number(message.seq), elements, this.roomFields(message.doc), this.canvasLookup(s), typeof message.batch === "string" ? message.batch : null));
    this.persist(s);
    this.adopt(s);
    if (agent && before) {
      this.showAgent(s, agent, before, elements);
    }
  }

  /** the canvas' elements of these ids as they are now (copies: the editor may change its objects) */
  private copiesOf(elements: readonly LiveEl[]) {
    const ids = new Set(elements.map((el) => el.id));
    const copies = new Map<string, any>();
    for (const el of this.api?.getSceneElementsIncludingDeleted() ?? []) {
      if (ids.has(el.id)) {
        copies.set(el.id, structuredClone(el));
      }
    }
    return copies;
  }

  /** someone's agent changed the scene: its cursor and highlight for a few seconds, and the glow on what it changed */
  private showAgent(s: Session, agent: AgentState, before: ReadonlyMap<string, any>, elements: readonly LiveEl[]) {
    if (!agent.selection.length && !agent.pointer) {
      return; // comments only: nothing on the canvas to point at
    }
    s.agents.set(agent.agent.id, agent);
    this.showCollaborators(s);
    if (this.api?.getAppState().name === s.name) {
      showAgentChange(this.api, before, elements as any, agent.agent.name);
    }
  }

  /** agents whose time is up (or whose tab left) go, their highlights before them; this tab's own agent marker when its time is up */
  private dropAgents(s: Session, gone: string | null = null) {
    const expired = expiredAgents(s.agents, Date.now(), gone);
    for (const id of expired) {
      s.agents.delete(id);
    }
    const faded = fadeHighlights(s.agents.values(), Date.now());
    if (expired.length || faded || this.shownWorking !== agentActivity.working()) {
      this.showCollaborators(s);
    }
  }

  private onRefused(s: Session, message: any) {
    const batch = this.batchOf(s, String(message.batch ?? ""));
    if (message.retry) {
      // the server could not store it now, or doesn't know whether it did (a group whose next part
      // didn't come): a new connection in a moment, whose hello asks which batches the room has (the
      // rest goes again, in order)
      if (s.live.inflight.some((sent) => sent.id === batch)) {
        s.ws?.close(4000, "retry");
      }
      return;
    }
    this.localDoc(s);
    const reason = typeof message.reason === "string" ? message.reason : "the server refused this change";
    const answer = s.live.refused(batch, this.canvasLookup(s), reason);
    s.queue.splice(0, s.queue.length, ...s.queue.filter((queued) => queued.id !== batch));
    this.show(s, answer);
    this.persist(s);
    s.notice = answer.kept ? KEPT_NOTICE(reason) : `Not saved: ${reason}`;
    s.refusedIds.set(batch, { reason: s.notice, rolledBack: !answer.kept });
    for (const id of [...s.refusedIds.keys()].slice(0, Math.max(0, s.refusedIds.size - MAX_REFUSED_KEPT))) {
      s.refusedIds.delete(id); // only the latest: a flush asks about the batches of the edit it reports
    }
    this.publish();
    this.adopt(s);
  }

  /** the batch an answer is about: a group's for one of its parts (`<group>:<n>`, transport only) */
  private batchOf(s: Session, id: string) {
    const group = id.replace(/:\d+$/, "");
    return group !== id && s.live.inflight.some((sent) => sent.id === group) ? group : id;
  }

  private onAccess(s: Session, role: RoomPerson["role"] | null) {
    if (!role) {
      s.notice = "You no longer have access to this scene";
      return; // the socket closes (4403)
    }
    const changed = s.me?.role !== role;
    if (s.me) {
      s.me = { ...s.me, role };
    }
    this.setRole(s, role);
    if (changed) {
      // the controller's read-only state (the bar, comments) comes from its listing: read again now
      void scenesController.syncNow({ refresh: true }).catch(() => {});
    }
  }

  private setRole(s: Session, role: RoomPerson["role"]) {
    const api = this.api;
    if (!api) {
      return;
    }
    if (viewOnlyRole(role)) {
      if (!api.getAppState().viewModeEnabled) {
        api.updateScene({ appState: { viewModeEnabled: true }, captureUpdate: CaptureUpdateAction.NEVER });
      }
      // held here from now on, also when the read-only bar switched it on (else a reader made a
      // commenter, then an editor, would stay in view mode)
      this.lockedView = true;
    } else {
      this.unlockView();
    }
    this.publish();
  }

  /** the view mode this session switched on goes off (not while the scene is read only here: the read-only bar holds it then) */
  private unlockView() {
    if (this.lockedView && this.api?.getAppState().viewModeEnabled && !scenesController.getState().sync.readOnly) {
      this.api.updateScene({ appState: { viewModeEnabled: false }, captureUpdate: CaptureUpdateAction.NEVER });
    }
    this.lockedView = false;
  }

  /**
   * Access to the open scene is gone (removed, the link switched off): it
   * stays on screen read only, nothing can be changed (the controller's
   * listing then says so for good: the read-only bar).
   */
  private lockLostScene(s: Session) {
    const api = this.api;
    if (api?.getAppState().name === s.name && !api.getAppState().viewModeEnabled) {
      api.updateScene({ appState: { viewModeEnabled: true }, captureUpdate: CaptureUpdateAction.NEVER });
    }
  }

  /** the open scene's comments changed (a new thread, a reply, an edit, a delete, resolve, reopen): to the room like a canvas change */
  private readonly onCommentsChange = () => {
    const key = commentStore.editorKey();
    if (key === this.commentsKey) {
      return;
    }
    this.commentsKey = key;
    const s = this.session;
    if (!s || this.api?.getAppState().name !== s.name || s.me?.role === "read") {
      return;
    }
    if (s.paused) {
      this.resumeIfChanged(s);
    } else if (s.joined) {
      this.scheduleSend(s);
    }
  };

  // ---------------------------------------------------------------------------
  // the canvas
  // ---------------------------------------------------------------------------

  /** the canvas by id, for the session's LiveDoc (which learns what the user is busy with now) */
  private canvasLookup(s?: Session) {
    if (s && this.api) {
      s.live.busy = gestureIds(this.api.getAppState() as any);
    }
    const map = new Map<string, LiveEl>();
    for (const el of this.api?.getSceneElementsIncludingDeleted() ?? []) {
      map.set(el.id, el as unknown as LiveEl);
    }
    return (id: string) => map.get(id);
  }

  /** the scene's other fields as this tab has them */
  private docNow(): LiveDocFields {
    const api = this.api!;
    const appState = api.getAppState() as unknown as Record<string, unknown>;
    const fields: LiveDocFields = {};
    for (const key of DOC_KEYS) {
      if (appState[key] !== undefined) {
        fields[key] = appState[key];
      }
    }
    fields.kurviqComments = commentStore.editorList();
    const fonts = fontsOf(api.getSceneElements());
    if (fonts.length) {
      fields.kurviqFonts = fonts;
    }
    return fields;
  }

  private localDoc(s: Session) {
    s.live.localDoc(this.docFor(s));
  }

  /** the doc fields this tab's role writes: all (editors), the comments (commenters), none (readers) */
  private docFor(s: Session): LiveDocFields {
    const role = s.me?.role ?? "write";
    if (role === "read") {
      return {};
    }
    const doc = this.docNow();
    if (role === "comment") {
      return doc.kurviqComments === undefined ? {} : { kurviqComments: doc.kurviqComments };
    }
    return doc;
  }

  /** the room's doc as fields; its fonts are registered (elements from the room may use them before they are shown) */
  private roomFields(doc: unknown) {
    const fields = pickDoc(flatDoc(doc as any));
    if (Array.isArray(fields.kurviqFonts)) {
      registerSceneFonts({ kurviqFonts: fields.kurviqFonts }).catch(() => {});
    }
    return fields;
  }

  /**
   * The canvas' elements as this tab's own content: someone's preview is
   * replaced by the room's version of it (or left out, a new one), an
   * element the user is busy with gets the room's change that waits for the
   * gesture's end. The controller's copy and the browser's saved canvas use
   * this (a reload or the controller's merge then starts from the seq this
   * tab has, not from an older version of the element).
   */
  readonly ownElements = <T extends { id: string }>(elements: readonly T[]): readonly T[] => {
    const s = this.session;
    if (!s || this.api?.getAppState().name !== s.name) {
      return elements;
    }
    return elements.flatMap((el) => {
      if (!s.previews.has(el.id)) {
        // an element the user is busy with while a room change to it waits: with that change
        return [s.live.ownView(el as unknown as LiveEl) as unknown as T];
      }
      const room = s.live.confirmedOf(el.id);
      return room ? [room as unknown as T] : [];
    });
  };

  /** what the room's answers change: into the canvas (never into the undo history) */
  private show(s: Session, shown: { elements: LiveEl[]; doc: LiveDocFields }) {
    const api = this.api;
    if (!api || s.closed || api.getAppState().name !== s.name) {
      return;
    }
    const doc = shown.doc;
    const appState = docAppState(doc);
    if (shown.elements.length || appState) {
      this.putElements(shown.elements, appState);
    }
    if (Array.isArray(doc.kurviqComments)) {
      commentStore.load(doc.kurviqComments);
    }
    this.fetchFiles(s, shown.elements);
  }

  /** elements into the canvas by id, in z-order; the ones the user is drawing or dragging stay as they are (LiveDoc keeps the room's change to them for later) */
  private putElements(elements: readonly LiveEl[], appState: Record<string, unknown> | null, remove: readonly string[] = []) {
    const api = this.api!;
    const busy = gestureIds(api.getAppState() as any);
    const byId = new Map<string, unknown>(api.getSceneElementsIncludingDeleted().map((el) => [el.id, el]));
    for (const el of elements) {
      if (!busy.has(el.id)) {
        byId.set(el.id, el);
      }
    }
    for (const id of remove) {
      byId.delete(id);
    }
    const next = [...byId.values()].sort((a, b) => byIndex(a as LiveEl, b as LiveEl));
    api.updateScene({ elements: next as any, ...(appState ? { appState: appState as any } : {}), captureUpdate: CaptureUpdateAction.NEVER });
  }

  /** images of these elements this tab doesn't have: read from the server, one at a time each */
  private fetchFiles(s: Session, elements: readonly LiveEl[]) {
    const api = this.api!;
    const have = api.getFiles();
    for (const fileId of missingFiles(elements, (id) => !!have[id] || s.fetching.has(id))) {
      s.fetching.add(fileId);
      void this.fetchFile(s, fileId).finally(() => s.fetching.delete(fileId));
    }
  }

  private async fetchFile(s: Session, fileId: string) {
    try {
      const res = await fetch(`/api/scenes/${s.id}/files/${encodeURIComponent(fileId)}`, { credentials: "same-origin" });
      if (!res.ok) {
        return;
      }
      const blob = await res.blob();
      const dataURL = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
        reader.onerror = () => reject(new Error("image not readable"));
        reader.readAsDataURL(blob);
      });
      s.serverFiles.add(fileId);
      this.api?.addFiles([{ id: fileId, mimeType: blob.type, dataURL, created: Date.now() } as unknown as BinaryFileData]);
    } catch {
      // shown as a placeholder; the next change of the element tries again
    }
  }

  /** one image to the server; failed: tried again later (missingUploads), refused for good: refusedUploads */
  private async uploadFile(s: Session, fileId: string) {
    const file = this.api?.getFiles()[fileId];
    if (!file) {
      return; // not in this tab: nothing to upload from here
    }
    try {
      const blob = await (await fetch(file.dataURL)).blob();
      const res = await fetch(`/api/scenes/${s.id}/files/${encodeURIComponent(fileId)}`, {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": file.mimeType },
        body: blob,
      });
      if (res.ok) {
        s.serverFiles.add(fileId);
        s.missingUploads.delete(fileId);
        return;
      }
      if (uploadRefused(res.status)) {
        const { error } = (await res.json().catch(() => ({}))) as { error?: unknown };
        s.missingUploads.delete(fileId);
        s.refusedUploads.set(fileId, typeof error === "string" ? error : `the server refused it (${res.status})`);
        return;
      }
    } catch {
      // offline, or the image can't be read: tried again
    }
    s.missingUploads.add(fileId);
  }

  /** images of a batch the server doesn't have yet: uploaded before the batch, one at a time (a failed one by retryUploads) */
  private async uploadFiles(s: Session, batch: LiveBatch) {
    const files = this.api?.getFiles() ?? {};
    const skip = (id: string) => s.serverFiles.has(id) || !files[id] || s.missingUploads.has(id) || s.refusedUploads.has(id);
    for (const fileId of missingFiles(batch.elements.map((change) => change.el), skip)) {
      await this.uploadFile(s, fileId); // NOSONAR S9382: one image at a time on purpose
    }
  }

  /**
   * A batch's elements whose image the server doesn't have (its upload
   * failed or was refused) wait here: never in the room without their
   * bytes. False: nothing of the batch is left to send.
   */
  private holdBackImages(s: Session, batch: LiveBatch) {
    const waiting = (id: string) => !s.missingUploads.has(id) && !s.refusedUploads.has(id);
    const count = batch.elements.length;
    const left = s.live.holdBackImages(batch, (el) => missingFiles([el], waiting).length > 0);
    if (batch.elements.length !== count) {
      s.persisted = "held"; // never a kept list's mark: the list is written anew (without what waits here)
      this.persist(s);
    }
    return left;
  }

  /** images whose upload failed: tried again (every UPLOAD_RETRY_MS, from tick); their elements go once they are there */
  private retryUploads(s: Session) {
    if (!s.missingUploads.size || !s.joined || Date.now() - s.lastUploadTry < UPLOAD_RETRY_MS) {
      return;
    }
    s.lastUploadTry = Date.now();
    void (async () => {
      const used = new Set(missingFiles((this.api?.getSceneElementsIncludingDeleted() ?? []) as unknown as LiveEl[], () => false));
      for (const fileId of [...s.missingUploads]) { // NOSONAR S7747: a copy, the loop deletes from this set (and awaits)
        if (used.has(fileId)) {
          await this.uploadFile(s, fileId); // NOSONAR S9382: one image at a time on purpose
        } else {
          s.missingUploads.delete(fileId); // no element shows it any more
        }
      }
      this.collectNow(s);
      this.adopt(s);
    })();
  }

  /** an image the server refused: said in the chip while an element on the canvas shows it */
  private noteRefusedImages(s: Session) {
    const notice = this.refusedImageNotice(s);
    const mine = !!s.notice?.startsWith("Image not saved: ");
    if (notice !== s.notice && (notice ? !keptHereNotice(s.notice) : mine)) {
      s.notice = notice;
      this.publish();
    }
  }

  /** an image the server refused for good that an element on the canvas still shows: why (null: none) */
  private refusedImageNotice(s: Session) {
    if (!s.refusedUploads.size) {
      return null;
    }
    const used = new Set(missingFiles((this.api?.getSceneElementsIncludingDeleted() ?? []) as unknown as LiveEl[], () => false));
    const reason = [...s.refusedUploads].find(([fileId]) => used.has(fileId))?.[1];
    return reason ? `Image not saved: ${reason}` : null;
  }

  /** batches into the send queue: they leave in this order */
  private enqueue(s: Session, batches: readonly LiveBatch[]) {
    s.queue.push(...batches);
    void this.pump(s);
  }

  /** the queue's batches to the room in order, each after its images (a failed one is noted and tried again) */
  private async pump(s: Session) {
    if (s.pumping) {
      return;
    }
    s.pumping = true;
    try {
      while (s.queue.length && s.joined && !s.closed) {
        const batch = s.queue[0];
        await this.uploadFiles(s, batch); // NOSONAR S9382: in order on purpose
        if (s.queue[0] !== batch || !s.joined) {
          continue; // the queue was collected anew meanwhile (a reconnect)
        }
        s.queue.shift();
        const send = this.holdBackImages(s, batch);
        this.noteRefusedImages(s);
        if (!send) {
          continue;
        }
        // what the room reads of each change (`edited` stays here); a group's in parts it commits as one
        for (const update of updateMessages(batch, s.live.outgoing(batch))) {
          s.send(update);
        }
      }
    } finally {
      s.pumping = false;
    }
  }

  private onCanvasChange() {
    const s = this.session;
    const api = this.api;
    if (!s || api?.getAppState().name !== s.name) {
      return;
    }
    if (s.paused) {
      this.resumeIfChanged(s);
      return;
    }
    if (!s.joined) {
      return;
    }
    if (gestureIds(api.getAppState() as any).size) {
      this.schedulePreview(s);
    } else {
      this.scheduleSend(s);
    }
    this.sendSelection(s);
    this.sendViewport(s);
  }

  private scheduleSend(s: Session) {
    if (s.sendTimer !== undefined) {
      return;
    }
    s.sendTimer = setTimeout(() => {
      s.sendTimer = undefined;
      this.collectNow(s);
    }, s.hasOthers() ? SEND_TOGETHER_MS : SEND_ALONE_MS);
  }

  /** an element too large for the room: said in the chip (it is kept here, the scene stays unsaved) */
  private noteTooLarge(s: Session) {
    const notice = this.tooLargeNotice(s);
    if (notice !== s.notice && (notice || keptHereNotice(s.notice))) {
      s.notice = notice;
      this.publish();
    }
  }

  /** what is kept here because it is too large for the room (null: nothing) */
  private tooLargeNotice(s: Session) {
    if (s.live.tooLarge.size) {
      return TOO_LARGE;
    }
    if (s.live.kept.length) {
      return KEPT_NOTICE(s.live.kept[0].reason);
    }
    return s.live.tooLargeDoc.size ? DOC_TOO_LARGE : null;
  }

  /**
   * This tab's changes to the room now: the room's changes that waited for a
   * gesture to end first, then what changed here (a commenter sends only the
   * comments, a reader nothing). Nothing to send: the controller learns that
   * the canvas is the room's state.
   */
  private collectNow(s: Session, agent = false): LiveBatch[] {
    const api = this.api;
    const role = s.me?.role ?? "write";
    if (!api || !s.joined || s.closed || api.getAppState().name !== s.name || role === "read") {
      return [];
    }
    this.localDoc(s);
    this.show(s, { elements: s.live.catchUp(this.canvasLookup(s)), doc: {} });
    const elements = role === "comment" ? [] : (api.getSceneElementsIncludingDeleted() as unknown as LiveEl[]);
    const batches = s.live.collect(elements, this.docFor(s));
    if (agent) {
      for (const batch of batches) {
        batch.agent = true;
      }
    }
    this.persist(s);
    this.enqueue(s, batches);
    this.noteTooLarge(s);
    this.noteRefusedImages(s);
    if (batches.length) {
      this.publish();
    } else if (scenesController.getState().dirty) {
      this.adopt(s); // e.g. a preview taken back, the room's change after a gesture: maybe the room's state again
    }
    return batches;
  }

  private schedulePreview(s: Session) {
    if (!s.hasOthers() || s.previewTimer !== undefined) {
      return;
    }
    const wait = Math.max(0, PRESENCE_MS - (Date.now() - this.lastPreviewAt));
    s.previewTimer = setTimeout(() => {
      s.previewTimer = undefined;
      this.lastPreviewAt = Date.now();
      const api = this.api;
      if (!api || !s.joined) {
        return;
      }
      const elements = previewElements(s.live.unsentOf(api.getSceneElementsIncludingDeleted() as unknown as LiveEl[]));
      if (elements.length) {
        s.sendPresence({ t: "preview", elements });
      }
    }, wait);
  }

  /** the room confirmed: the controller's base is the room's seq (and nothing waits: saved) */
  private adopt(s: Session) {
    const api = this.api;
    if (!api || s.live.seq === null || api.getAppState().name !== s.name) {
      return;
    }
    this.localDoc(s);
    this.canvasLookup(s);
    const settled = s.live.settled(api.getSceneElementsIncludingDeleted() as unknown as LiveEl[]) && !s.missingUploads.size;
    scenesController.liveAdopt(s.name, String(s.live.seq), settled, s.id);
    this.publish();
  }

  /**
   * What waits goes to the room: `confirmed` with the seq once the room has
   * all of it and nothing waits here (LiveFlush); `refused` when the room or
   * the server refused something for good (a batch of this edit, an image,
   * an element too large; `rolledBack` when the room's refusal took it back
   * off the canvas), `pending` while it is on its way. Always with the
   * reason. The batches of this edit: those agents' edits made through this
   * tab since the last flush, and what goes now (their own outcome, also
   * when it came before this flush).
   */
  private async flush(name: string): Promise<LiveFlush> {
    const s = this.session;
    if (s?.name !== name) {
      return { saved: "pending", version: null, reason: LIVE_DOWN };
    }
    this.resume(s); // a long hidden tab: an agent's edit needs the room
    if (!(await waitFor(() => s.joined || s.closed, 5_000)) || s.closed) {
      return { saved: "pending", version: null, reason: LIVE_DOWN };
    }
    const watched = new Set([...s.agentIds, ...this.collectNow(s).map((batch) => batch.id)]);
    s.agentIds.clear();
    await waitFor(() => !s.live.inflight.length || s.closed || !s.joined, 10_000);
    const refused = this.refusedNotice(s, watched);
    if (refused) {
      return { saved: "refused", version: null, reason: refused.reason, ...(refused.rolledBack ? { rolledBack: true } : {}) };
    }
    if (s.live.inflight.length || s.live.seq === null || !this.isSettled(s)) {
      return { saved: "pending", version: null, reason: s.missingUploads.size ? UPLOAD_WAITING : NOT_CONFIRMED };
    }
    return { saved: "confirmed", version: String(s.live.seq) };
  }

  /** what the room or the server refused for good: of the batches `watched` (reported once), or what stays here; null: nothing */
  private refusedNotice(s: Session, watched: ReadonlySet<string>) {
    const refused = [...watched].map((id) => s.refusedIds.get(id)).find((entry) => !!entry);
    watched.forEach((id) => s.refusedIds.delete(id));
    if (refused) {
      return refused;
    }
    const notice = this.tooLargeNotice(s) ?? this.refusedImageNotice(s);
    return notice ? { reason: notice, rolledBack: false } : null;
  }

  // ---------------------------------------------------------------------------
  // presence: others' cursors, selections, previews, viewports; this tab's
  // ---------------------------------------------------------------------------

  private onJoin(s: Session, person: RoomPerson) {
    if (person?.id) {
      s.people.set(person.id, { person });
      // the newcomer learns where this tab is
      s.lastSelection = "";
      s.lastViewport = null;
      s.lastState = null;
      this.sendPresence(s);
      this.showCollaborators(s);
    }
  }

  private onLeave(s: Session, id: string) {
    s.people.delete(id);
    for (const agentId of expiredAgents(s.agents, -Infinity, id)) {
      s.agents.delete(agentId); // its tab left: its agent goes too
    }
    for (const [elId, preview] of s.previews) {
      if (preview.from === id) {
        this.takeBackPreview(s, elId);
      }
    }
    if (this.followStore.get()?.socketId === id) {
      this.followStore.set(null);
    }
    this.showCollaborators(s);
  }

  private onPresence(s: Session, updates: unknown) {
    if (!Array.isArray(updates)) {
      return;
    }
    for (const update of updates as Array<Record<string, unknown>>) {
      this.presenceOf(s, update);
    }
    this.showCollaborators(s);
  }

  /** one person's presence update */
  private presenceOf(s: Session, update: Record<string, unknown>) {
    const from = typeof update.from === "string" ? update.from : "";
    const state = s.people.get(from);
    if (!state) {
      return;
    }
    if (update.pointer) {
      state.pointer = update.pointer as RoomPointer;
    }
    if (Array.isArray(update.selection)) {
      state.selection = update.selection as string[];
    }
    if (typeof update.state === "string") {
      state.state = update.state as IdleState;
    }
    if (typeof update.agent === "boolean") {
      state.agent = update.agent;
    }
    if (update.viewport) {
      state.viewport = update.viewport as RoomViewport;
      if (this.followStore.get()?.socketId === from) {
        this.showViewport(state.viewport);
      }
    }
    if (Array.isArray(update.preview)) {
      this.showPreview(s, from, restored(update.preview));
    }
  }

  /** someone's element while they draw or drag it (not this tab's own changes) */
  private showPreview(s: Session, from: string, elements: LiveEl[]) {
    const api = this.api;
    if (api?.getAppState().name !== s.name) {
      return;
    }
    const canvas = this.canvasLookup(s);
    const shown = elements.filter((el) => !s.live.pendingOn(el.id, canvas));
    for (const el of shown) {
      s.live.shown(el);
      s.previews.set(el.id, { from, at: Date.now() });
    }
    if (shown.length) {
      this.putElements(shown, null);
      this.fetchFiles(s, shown);
    }
  }

  /** a preview that ended without a change: the room's version again (or gone) */
  private takeBackPreview(s: Session, id: string) {
    s.previews.delete(id);
    const room = s.live.confirmedOf(id);
    s.live.forget(id);
    if (room) {
      this.putElements([room], null);
    } else {
      this.putElements([], null, [id]);
    }
    if (!s.previews.size) {
      this.adopt(s); // nobody's preview left: the canvas may be the room's state again
    }
  }

  private dropPreviews(s: Session, all: boolean) {
    const now = Date.now();
    for (const [id, preview] of s.previews) {
      if (all || now - preview.at > PREVIEW_TTL_MS) {
        if (this.api?.getAppState().name === s.name) {
          this.takeBackPreview(s, id);
        } else {
          s.previews.delete(id);
        }
      }
    }
  }

  private showCollaborators(s: Session) {
    const api = this.api;
    if (!api || s.closed) {
      return;
    }
    const others = [...s.people.values()].filter((state) => state.person.id !== s.me?.id);
    this.shownWorking = agentActivity.working();
    const collaborators = others.length || s.agents.size ? collaboratorsOf(s.me, others, this.idleState(), s.agents.values(), this.shownWorking) : new Map();
    api.updateScene({ collaborators: collaborators as any, captureUpdate: CaptureUpdateAction.NEVER });
    this.publish();
  }

  private idleState(): IdleState {
    if (document.hidden) {
      return "away";
    }
    return Date.now() - this.lastInputAt > IDLE_MS ? "idle" : "active";
  }

  private sendPresence(s: Session) {
    this.sendSelection(s);
    this.sendViewport(s);
    this.sendState(s);
  }

  /** `send` now if the last went `every` ms ago, else once that time is up (the latest state then) */
  private throttled(s: Session, key: "viewport" | "selection", send: () => void) {
    const timer = key === "viewport" ? "viewportTimer" : "selectionTimer";
    const last = key === "viewport" ? "lastViewportAt" : "lastSelectionAt";
    if (s[timer] !== undefined) {
      return;
    }
    const wait = PRESENCE_SLOW_MS - (Date.now() - s[last]);
    if (wait <= 0) {
      s[last] = Date.now();
      send();
      return;
    }
    s[timer] = setTimeout(() => {
      s[timer] = undefined;
      s[last] = Date.now();
      send();
    }, wait);
  }

  private sendSelection(s: Session) {
    this.throttled(s, "selection", () => {
      const api = this.api;
      if (!api || !s.joined || !s.hasOthers()) {
        return;
      }
      const selected = api.getAppState().selectedElementIds;
      const ids = Object.keys(selected).filter((id) => selected[id]).sort((a, b) => a.localeCompare(b));
      const key = ids.join(",");
      if (key !== s.lastSelection && s.sendPresence({ t: "selection", ids })) {
        s.lastSelection = key;
      }
    });
  }

  private sendViewport(s: Session) {
    this.throttled(s, "viewport", () => {
      const api = this.api;
      if (!api || !s.joined || !s.hasOthers()) {
        return;
      }
      const next = viewportChange(s.lastViewport, viewportOf(api.getAppState()));
      if (next && s.sendPresence({ t: "viewport", ...next })) {
        s.lastViewport = next;
      }
    });
  }

  private sendState(s: Session) {
    if (!s.joined || !s.hasOthers()) {
      return;
    }
    const { message, key } = stateMessage(this.idleState(), agentActivity.working());
    if (key !== s.lastState && s.sendPresence(message)) {
      s.lastState = key;
    }
  }

  private readonly onPointerMove = (event: PointerEvent) => {
    this.lastInputAt = Date.now();
    if (!(event.target instanceof HTMLCanvasElement)) {
      return;
    }
    this.pointer.offer({ clientX: event.clientX, clientY: event.clientY, buttons: event.buttons });
  };

  /** a cursor move to the room (false: not sent, e.g. alone or hidden) */
  private sendPointer(move: PointerMove) {
    const s = this.session;
    const api = this.api;
    if (!s || !api || !s.joined || !s.hasOthers() || document.hidden) {
      return false;
    }
    const appState = api.getAppState();
    const { x, y } = viewportCoordsToSceneCoords(move, appState);
    s.sendPresence({ t: "pointer", x, y, tool: appState.activeTool.type === "laser" ? "laser" : "pointer", button: move.buttons ? "down" : "up" });
    return true;
  }

  private readonly onPointerLeave = () => {
    this.pointer.cancel(); // a move still waiting would show the cursor again after it left
    const s = this.session;
    if (s?.joined && s.hasOthers()) {
      s.sendPresence({ t: "pointer", x: 0, y: 0, gone: true });
    }
  };

  /** an agent's command ran in this tab: the others learn it (once, the state's key changes), this tab's own avatar shows it */
  private readonly onAgentWork = () => {
    const s = this.session;
    if (s) {
      this.sendState(s);
      if (this.shownWorking !== agentActivity.working()) {
        this.showCollaborators(s);
      }
    }
  };

  private readonly onInput = () => {
    this.lastInputAt = Date.now();
    const s = this.session;
    if (s && !s.lastState?.startsWith("active")) {
      this.sendState(s);
    }
  };

  private readonly onVisibility = () => {
    const s = this.session;
    if (document.hidden) {
      this.hiddenAt = Date.now();
    } else {
      this.hiddenAt = null;
      this.lastInputAt = Date.now();
      if (s) {
        this.resume(s);
      }
    }
    if (s) {
      this.sendState(s);
    }
  };

  /**
   * A tab started offline never learned who is signed in (the session waits
   * for that, target()): asked again when the network is back, and every
   * CONNECTION_RECHECK_MS while it stays unknown after a failed check.
   */
  private learnConnection(now: boolean) {
    const { user, error } = connection.getState();
    if (user !== undefined || (!now && (!error || Date.now() - this.connectionCheckAt < CONNECTION_RECHECK_MS))) {
      return;
    }
    this.connectionCheckAt = Date.now();
    void checkConnection();
  }

  /** every second: idle state, stale previews, a long hidden tab's socket */
  private tick() {
    this.tickCopy();
    this.learnConnection(false);
    const s = this.session;
    if (!s) {
      return;
    }
    this.sendState(s);
    this.dropPreviews(s, false);
    this.dropAgents(s);
    this.retryUploads(s);
    if (s.persisted) {
      this.persist(s); // the kept list's time, fresh while this tab is open
    }
    if (this.hiddenAt !== null && Date.now() - this.hiddenAt > HIDDEN_CLOSE_MS && s.ws && s.joined && this.isSettled(s)) {
      s.paused = true;
      s.ws.close(1000, "hidden");
    }
  }

  /** a held copy: taken over once its writer closed; this tab's record kept fresh (where Web Locks are missing) */
  private tickCopy() {
    if (this.copy?.hold && !this.copy.decided && !this.copy.deciding) {
      void this.decideCopy(this.copy);
    }
    if (this.copy?.hold && this.copy.ownHeld && !this.copy.pending && Date.now() - this.heldSavedAt > SAVED_REFRESH_MS) {
      this.heldSavedAt = Date.now();
      this.saveHeld(this.copy); // its time stays fresh while this tab is open (no Web Locks)
    }
    void openTabs()
      .then((open) => (this.openCache = open))
      .catch(() => {});
    const record = tabId ? readRecord(COPY_KEY) : null;
    if (record?.tab === tabId && Date.now() - record.at > SAVED_REFRESH_MS) {
      writeRecord(COPY_KEY, { ...record, at: Date.now() });
    }
  }

  private isSettled(s: Session) {
    const api = this.api;
    if (api?.getAppState().name !== s.name) {
      return true;
    }
    this.localDoc(s);
    this.canvasLookup(s);
    return s.live.settled(api.getSceneElementsIncludingDeleted() as unknown as LiveEl[]) && !s.queue.length && !s.missingUploads.size;
  }

  /** a session paused while the tab was hidden: connected again (shown again, or something to send) */
  private resume(s: Session) {
    if (!s.paused || s.closed) {
      return;
    }
    s.paused = false;
    if (this.hiddenAt !== null) {
      this.hiddenAt = Date.now(); // open for another while, even if still hidden
    }
    clearTimeout(s.retryTimer);
    this.connect(s);
  }

  /** the canvas changed while paused (an agent's edit in a hidden tab): connected again if there is something to send */
  private resumeIfChanged(s: Session) {
    if (!this.isSettled(s)) {
      this.resume(s);
    }
  }

  /**
   * An agent's edit of the open scene (../cowork.ts): what the user changed
   * before goes first in batches of its own (and the room's changes that
   * waited for a gesture's end come onto the canvas), then `apply` merges the
   * agent's edit with the canvas as it is now and puts it there; it goes at
   * once, marked as the agent's. `apply` must read the canvas when called. Not live
   * right now (offline, reconnecting, paused): applied, and sent later as
   * ordinary changes (the agent's presence is only for the moment).
   */
  private agentLive(name: string) {
    const s = this.session;
    return !!s && s.name === name && s.joined && !s.closed && !s.paused && this.api?.getAppState().name === name;
  }

  readonly agentEdit = (apply: () => void) => {
    const s = this.session;
    if (!s?.joined || s.closed || s.paused || this.api?.getAppState().name !== s.name) {
      apply();
      return;
    }
    this.collectNow(s);
    apply();
    for (const batch of this.collectNow(s, true)) {
      s.agentIds.add(batch.id); // the flush that reports this edit asks about these
    }
  };

  // ---------------------------------------------------------------------------
  // follow (Excalidraw's avatars: click one to follow that person's viewport)
  // ---------------------------------------------------------------------------

  private onFollow(user: UserToFollow | null) {
    this.followStore.set(user);
    const viewport = user ? this.session?.people.get(user.socketId)?.viewport : undefined;
    if (viewport) {
      this.showViewport(viewport);
    }
  }

  private showViewport(viewport: RoomViewport) {
    const api = this.api;
    if (!api) {
      return;
    }
    const { width, height } = api.getAppState();
    const view = followView(viewport, width, height);
    api.updateScene({ appState: { scrollX: view.scrollX, scrollY: view.scrollY, zoom: { value: view.zoom as any } }, captureUpdate: CaptureUpdateAction.NEVER });
  }

  /** stop following (the "Following …" frame's close button) */
  readonly unfollow = () => {
    this.followStore.set(null);
  };

  /** the user reloads (the "Kurviq was updated" notice); edits not confirmed by the room are in this browser's copy */
  readonly reloadPage = () => {
    location.reload();
  };

  private setView(next: LiveView) {
    const now = this.view.get();
    if ((Object.keys(next) as (keyof LiveView)[]).some((key) => now[key] !== next[key])) {
      this.view.set(next);
    }
  }

  private publish() {
    const s = this.session;
    if (!s) {
      this.setView({ ...OFF, notice: this.view.get().notice, reload: this.view.get().reload });
      return;
    }
    const role = s.me?.role;
    const readOnly = liveReadOnlyText(role);
    this.setView({
      status: s.status,
      others: s.othersCount(),
      waiting: s.live.inflight.reduce((sum, batch) => sum + batch.elements.length, 0),
      readOnly,
      notice: s.notice,
      reload: s.reload,
    });
  }
}

/** an image upload the server refuses for good (too large, over the quota, not an image): not tried again */
export const uploadRefused = (status: number) => status === 400 || status === 413 || status === 415 || status === 422;

/** the chip's words for a role that can't draw (null: it can) */
export const liveReadOnlyText = (role: string | null | undefined) => {
  if (role === "read") {
    return "Read-only · the owner can give you access";
  }
  return role === "comment" ? "Comment only · the owner can give you edit access" : null;
};

export const cloudLive = new CloudLive();
liveRole.provide(cloudLive.role);

if (import.meta.env.DEV || import.meta.env.VITE_APP_GOOGLE_API_BASE) {
  // dev and fake-Google builds (local QA, the e2e scripts)
  (window as any).__cloudLive = cloudLive;
}
