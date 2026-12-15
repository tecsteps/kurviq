// One open scene: its state in memory, the tabs connected to it, and the one
// queue every write of the scene goes through (live batches and whole-scene
// saves alike). Commit, then broadcast: a tab never sees a seq the database
// doesn't have.
//
// Sockets are behind the small `Conn` interface, so the room runs in unit
// tests without a network (../../../../scenes-plugin/test/cloudRoom.test.ts).

import { randomInt } from "node:crypto";

import { authorKey, commenterRefusal, commentsOf } from "../../../../scenes-mcp/sceneComments.mjs";

import { allowed, atLeast } from "../access";
import { applyBatch, batchOfScene, BatchRefused, drawingDiffers, orderedElements, withTombstones } from "./core";
import { writeBudget } from "./queueLimits";

import type { Role } from "../store";
import type { Accepted, Batch, Doc, El, SceneState } from "./core";
import type { Waiting, WriteBudget } from "./queueLimits";

export const PROTOCOL = 1;
/** the oldest protocol a tab may still speak (an old PWA bundle older than this is asked to reload) */
export const OLDEST_PROTOCOL = 1;

/**
 * What a tab tells the others without storing it. "agent": whether an agent
 * worked through this tab in the last minutes (a boolean that comes with the
 * tab's "state" message, ../live.ts presenceOf; checked as msg.state).
 */
export type PresenceKind = "pointer" | "selection" | "state" | "preview" | "viewport" | "agent";

export type Person = { id: string; userId: string; name: string; avatar: string | null; color: string; role: Role };

/** a person as one tab gets them: `account` (the domain of their email) only for those who may see members' emails (`seesAccounts`) */
export type PersonView = Person & { account?: string };

/**
 * Who sees the others' accounts (the domain of their email, e.g. "Fabian
 * Wesner · enstoke.com", so two accounts of one person can be told apart):
 * those who see the people added with their email addresses in the share
 * dialog anyway (../sharing.ts sharingOf: the owner, and people added with
 * Can edit by their own entry). Through the link alone (any role), or added
 * with view / comment, a person sees names and pictures only.
 */
export const seesAccounts = (entry: Role | null | undefined) => atLeast(entry, "write");

/** the domain of an email address (lowercased; null: not an address) */
export const accountOf = (email: string | null | undefined): string | null => {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  const domain = at > 0 ? email.slice(at + 1).trim().toLowerCase() : "";
  return /^[a-z0-9.-]{1,190}$/.test(domain) ? domain : null;
};

/** `other` as the tab `viewer` gets them (its account only when the viewer may see it) */
export const personFor = (viewer: Pick<Conn, "seesAccounts">, other: Pick<Conn, "person" | "email">): PersonView => {
  const account = viewer.seesAccounts ? accountOf(other.email) : null;
  return account ? { ...other.person, account } : other.person;
};

export interface Conn {
  readonly id: string;
  readonly person: Person;
  /** the account's email (comment ownership) */
  readonly email: string;
  /** when the tab's sign-in was made (ms; ../../edge.ts EdgeUser): it ends with a "sign out everywhere" after it */
  readonly signedInAt?: number;
  /** the session the socket was opened with (SERVER_STATE on): signed out on that device, the tab is refused like after "sign out everywhere" */
  readonly sid?: string;
  /** this tab gets the others' accounts (`seesAccounts` of its own entry; set by the room when it joins and when its access changes) */
  seesAccounts?: boolean;
  /**
   * A message to the tab. `frame`: the same message as JSON, serialized once
   * for several tabs (a broadcast, a presence tick): sent as it is.
   */
  send(message: unknown, frame?: Frame): void;
  close(code: number, reason: string): void;
  isOpen(): boolean;
}

/** a message serialized once: its JSON (as UTF-8 bytes when shared by many tabs) */
export type Frame = string | Uint8Array;

/** a joining tab's access: a role, none (null), or its session ended */
type JoinRole = Role | null | "signedOut";

/** a message as one shared frame (every tab gets the same bytes, no copy per tab) */
export const frameOf = (message: unknown): Frame => Buffer.from(JSON.stringify(message));

/**
 * One presence message for a tab: the others' updates, each serialized once
 * per tick (`parts`, by index), joined as JSON.stringify would write them.
 */
export const presenceFrame = (parts: readonly string[]) => `{"t":"presence","updates":[${parts.join(",")}]}`;

/**
 * One tick's presence updates, each serialized once (not once per tab that
 * gets it): `sendTo` gives a tab the others' updates, nothing when there are
 * none. Tabs that sent nothing this tick share one frame.
 */
const presenceFrames = (updates: ReadonlyArray<{ from: string }>) => {
  const parts = updates.map((update) => JSON.stringify(update));
  let toAll: Frame | null = null;
  return {
    sendTo(conn: Conn) {
      const mine = updates.findIndex((update) => update.from === conn.id);
      if (mine === -1) {
        toAll ??= Buffer.from(presenceFrame(parts));
        conn.send({ t: "presence", updates }, toAll);
      } else if (updates.length > 1) {
        conn.send({ t: "presence", updates: updates.filter((_, i) => i !== mine) }, presenceFrame(parts.filter((_, i) => i !== mine)));
      }
    },
  };
};

/**
 * An agent working through a person's tab, as the others see it: named after
 * that person by the server (../live.ts agentOf), never by the tab.
 */
export type RoomAgent = { id: string; name: string; color: string };

export type Submitter = {
  /** the account (every change is someone's) */
  by: string;
  role: Role | null;
  email: string | null;
  kind?: "user" | "agent" | "import" | "restore";
  origin?: string;
  /** the change is an agent's, made through the sending tab: the others see it as that agent (cursor, highlight) */
  agent?: RoomAgent;
  /** a live tab's sign-in (Conn.signedInAt): ended since (signed out everywhere), the change is not stored */
  signedInAt?: number;
  /** its session (Conn.sid, the request's edge identity): ended since, the change is not stored either */
  sid?: string;
};

/** the sign-in a socket came with has ended (signed out everywhere): nothing is stored, the socket closes (4401) */
export class SignedOut extends Error {
  constructor() {
    super("Signed out");
  }
}

/** a whole-scene save based on an older version: the current one is `seq` */
export class StaleBase extends Error {
  constructor(readonly seq: number) {
    super("The scene changed in the meantime");
  }
}

/** what the room needs from the outside: storage and the clock */
export interface RoomStore {
  load(): Promise<SceneState>;
  commit(args: { expected: number; accepted: Accepted; doc: Doc; by: string; kind: "user" | "agent" | "import" | "restore"; batchId: string }): Promise<number>;
  seqOfBatch(batchId: string): Promise<number | null>;
  /** which of these batch ids are stored (one query) */
  landed(batchIds: readonly string[]): Promise<Set<string>>;
  /** ids of elements changed after `since` (null: too old, send everything) */
  changedSince(since: number): Promise<string[] | null>;
  /** a change was committed as `seq` (the public snapshot follows, ../publicSnapshot.ts) */
  committed?(seq: number): void;
  /**
   * A person's access as the database has it now (../access.ts): their role
   * (null: none) and whether the scene is in the trash (or gone). Asked when a
   * tab joins and before every commit, so a removal or a trash always wins
   * over a socket opened, or a change queued, before it. `signedInAt`: a live
   * tab's sign-in, `sid` its session; `signedOut` when it has ended since
   * (sign out everywhere, or that session signed out).
   */
  access?(userId: string, signedInAt?: number, sid?: string): Promise<{ role: Role | null; trashed: boolean; signedOut?: boolean; entry?: Role | null }>;
}

/**
 * `drawingIgnored`: a whole save taken as comments only (the submitter may
 * only comment) whose elements, settings or fonts differ from the room's:
 * those were not stored (the tab keeps them).
 */
export type SubmitResult = { seq: number; accepted: Accepted | null; duplicate?: boolean; drawingIgnored?: boolean };

const COLORS = ["#e03131", "#2f9e44", "#1971c2", "#f08c00", "#9c36b5", "#0c8599", "#e8590c", "#5c940d", "#c2255c", "#3b5bdb"];

/** a person's colour: the same in every scene (from their account id) */
export const colorOf = (key: string) => {
  let hash = 0;
  for (const char of key) {
    hash = (Math.imul(hash, 31) + (char.codePointAt(0) ?? 0)) >>> 0; // 32-bit unsigned
  }
  return COLORS[hash % COLORS.length];
};

export const MAX_MEMBER_SOCKETS = 50;
/** cursors and previews go out in ticks: one message per receiver per tick */
export const TICK_MS = 50;

const nonce = () => randomInt(1, 2 ** 31 - 1);

/** the close code of an account's sockets after "sign out everywhere" or its deletion (not final: a tab with a session left reconnects) */
export const SIGNED_OUT_CLOSE = 4401;

/** how long a batch id a tab gave up on (named in a hello, not landed) is refused */
export const ABANDONED_MS = 10 * 60_000;

export class Room {
  private state: SceneState | null = null;
  private loading: Promise<SceneState> | null = null;
  /** a commit whose answer was lost (stored or not): the seq before it and the batch */
  private unsure: { seq: number; batchId: string } | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  /** the writes in the queue (waiting or being committed), bounded by the budget (./queueLimits.ts) */
  private readonly waiting: Waiting = { batches: 0, bytes: 0 };
  /**
   * Batch ids a joining tab named as unanswered that the room didn't have:
   * the tab sends their changes again under new ids, so a late copy (an old
   * socket's frame, buffered on the way) is refused instead of undoing newer
   * changes. Ids are random per batch: no tab can name another's.
   */
  private readonly abandoned = new Map<string, number>();
  readonly conns = new Map<string, Conn>();
  /** tabs between their hello and their init: their access is read again before they are in */
  private readonly joining = new Map<string, Conn>();
  /** joining tabs whose access changed while it was being read */
  private readonly recheck = new Set<string>();
  /** closed for good (dropped: trashed or deleted; shutdown): nobody joins it any more */
  closed = false;
  /** cursors, selections and previews waiting for the next tick, by sender */
  private readonly pending = new Map<string, Record<string, unknown>>();
  private tick: ReturnType<typeof setTimeout> | null = null;
  lastActive = Date.now();

  constructor(
    readonly sceneId: string,
    private readonly store: RoomStore,
    private readonly now: () => number = Date.now,
    private readonly budget: WriteBudget = writeBudget,
  ) {}

  /** the state (loaded once) */
  async current(): Promise<SceneState> {
    if (this.state) {
      return this.state;
    }
    this.loading ??= this.store.load().then(async (state) => {
      await this.announceLost(state);
      this.state = state;
      return state;
    });
    try {
      return await this.loading;
    } finally {
      this.loading = null;
    }
  }

  /**
   * After a commit whose answer was lost: if it was stored after all, the
   * tabs never got its "applied". They get it now (its elements and the doc),
   * before anything newer, so nobody misses it.
   */
  private async announceLost(state: SceneState) {
    const lost = this.unsure;
    this.unsure = null;
    if (!lost || state.seq <= lost.seq) {
      return;
    }
    const ids = await this.store.changedSince(lost.seq);
    const elements = ids ? ids.map((id) => state.elements.get(id)).filter((el): el is El => !!el) : orderedElements(state.elements.values());
    this.broadcastApplied({ t: "applied", seq: state.seq, by: null, batch: lost.batchId, elements, doc: state.doc });
  }

  /** run writes one at a time */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  /**
   * A write into the queue, unless too much waits already (this room's queue,
   * or all rooms' together): then it is refused with a RoomBusy before
   * anything is read or stored, and its sender tries again later. `bytes`:
   * the size of the message it came in.
   */
  private write<T>(bytes: number, fn: () => Promise<T>, held = 0): Promise<T> {
    const busy = this.budget.refusal(this.waiting, bytes, held);
    if (busy) {
      this.release(held);
      return Promise.reject(busy);
    }
    this.waiting.batches += 1;
    this.waiting.bytes += bytes;
    this.budget.add(1, bytes);
    return this.serial(fn).finally(() => {
      this.waiting.batches -= 1;
      this.waiting.bytes -= bytes;
      this.budget.add(-1, bytes);
      this.release(held);
    });
  }

  /**
   * Bytes of a group's parts staged until its last part comes (./groups.ts):
   * counted like waiting writes, refused as busy when too much waits (`own`:
   * the group's bytes staged already).
   */
  hold(bytes: number, own: number) {
    const busy = this.budget.refusal(this.waiting, bytes, own);
    if (!busy) {
      this.waiting.bytes += bytes;
      this.budget.add(0, bytes);
    }
    return busy;
  }

  /** staged bytes no longer waiting (the group dropped, or its write done) */
  release(bytes: number) {
    if (bytes) {
      this.waiting.bytes -= bytes;
      this.budget.add(0, -bytes);
    }
  }

  /**
   * One batch into the scene: reconciled on a copy of the state, checked
   * against the role, committed, then swapped in and broadcast. A batch id
   * seen before answers with its seq. Refused with a RoomBusy (nothing
   * stored, send it again later) when too much waits (`write`). `held`: a
   * group's staged bytes (./groups.ts), released when this write ends.
   */
  submit(batch: Batch, who: Submitter, bytes = 0, held = 0): Promise<SubmitResult> {
    return this.write(bytes, async () => {
      const known = await this.known(batch?.id);
      if (known) {
        return known;
      }
      if (this.abandoned.has(batch.id)) {
        throw new BatchRefused("This change was sent again under a new id");
      }
      return this.apply(batch, await this.current(), who);
    }, held);
  }

  /**
   * A whole scene (a save from a tab, an agent, an import): turned into a
   * batch against the state at that moment, inside the queue, so no live
   * change can land in between. `base`: the seq the content is based on
   * (undefined: overwrite); another one throws a StaleBase with the current.
   */
  submitWhole(scene: Parameters<typeof batchOfScene>[1], batchId: string, base: string | undefined, who: Submitter, bytes = 0): Promise<SubmitResult> {
    return this.write(bytes, async () => {
      const commentsOnly = !atLeast(who.role, "write");
      const known = await this.known(batchId);
      if (known) {
        return commentsOnly ? { ...known, drawingIgnored: drawingDiffers(await this.current(), scene) } : known;
      }
      const state = await this.current();
      if (base !== undefined && base !== String(state.seq)) {
        throw new StaleBase(state.seq);
      }
      if (!commentsOnly) {
        return this.apply(batchOfScene(state, scene, batchId), state, who);
      }
      // a commenter's copy may be older than the scene: from it only the comments are taken
      const batch = batchOfScene(state, { kurviqComments: scene.kurviqComments ?? [] }, batchId);
      batch.elements = [];
      const ignored = drawingDiffers(state, scene);
      return { ...(await this.apply(batch, state, who)), drawingIgnored: ignored };
    });
  }

  /** a batch id stored before: its seq (a resend), else null */
  private async known(batchId: unknown): Promise<SubmitResult | null> {
    this.lastActive = this.now();
    if (typeof batchId !== "string" || !/^[\w.:-]{1,80}$/.test(batchId)) {
      throw new BatchRefused("A change needs an id");
    }
    const seq = await this.store.seqOfBatch(batchId);
    if (seq !== null && this.unsure) {
      await this.current(); // a resend of a change whose answer was lost: the tabs get it now (announceLost)
    }
    return seq === null ? null : { seq, accepted: null, duplicate: true };
  }

  /** inside the queue: apply on a copy, check, commit, swap in, broadcast */
  private async apply(batch: Batch, state: SceneState, who: Submitter): Promise<SubmitResult> {
    const { by, email, kind = "user", origin, agent } = who;
    const role = await this.roleNow(who);
    const draft: SceneState = { seq: state.seq, elements: new Map(state.elements), doc: state.doc };
    const accepted = applyBatch(draft, batch, { now: this.now(), stamp: nonce });
    await checkRole(state, accepted, role, email, this.now());
    if (!accepted.elements.length && !Object.keys(accepted.doc).length) {
      return { seq: state.seq, accepted };
    }
    let seq: number;
    try {
      seq = await this.store.commit({ expected: state.seq, accepted, doc: draft.doc, by, kind, batchId: batch.id });
    } catch (error) {
      if (error instanceof BatchRefused) {
        throw error; // refused by the database (the scene went to the trash): nothing was stored
      }
      // stored or not (an answer lost after COMMIT): read the scene again before the next change
      this.state = null;
      this.unsure = { seq: state.seq, batchId: batch.id };
      throw error;
    }
    draft.seq = seq;
    if (this.state === state) {
      this.state = draft;
    }
    this.broadcastApplied({ t: "applied", seq, by: origin ?? null, batch: batch.id, elements: accepted.elements, doc: accepted.doc, ...(agent ? { agent } : {}) });
    this.store.committed?.(seq);
    return { seq, accepted };
  }

  /**
   * The role a change is checked against: the database's now (a change queued
   * before a removal, a role change or a trash lands after it), else the one
   * it was sent with. Nothing lands in a trashed scene.
   */
  private async roleNow(who: Submitter): Promise<Role | null> {
    if (!this.store.access) {
      return who.role;
    }
    const now = await this.store.access(who.by, who.signedInAt, who.sid);
    if (now.signedOut) {
      throw new SignedOut();
    }
    if (now.trashed) {
      throw new BatchRefused("This scene is in the trash");
    }
    if (!now.role) {
      throw new BatchRefused("You no longer have access to this scene");
    }
    return now.role;
  }

  /**
   * A joining tab's access, read from the database (null: none any more).
   * Read again if it changed while it was read (`setRole`), so nothing
   * changes between the last read and the tab being in.
   */
  private async joinRole(conn: Conn): Promise<{ role: JoinRole; entry: Role | null }> {
    if (!this.store.access) {
      return { role: conn.person.role, entry: null }; // no entry known: no accounts shown
    }
    let role: JoinRole;
    let entry: Role | null;
    do {
      this.recheck.delete(conn.id);
      const now = await this.store.access(conn.person.userId, conn.signedInAt, conn.sid); // NOSONAR S9382: read again only when it changed meanwhile
      role = now.signedOut ? "signedOut" : now.role;
      entry = now.entry ?? null;
    } while (this.recheck.has(conn.id));
    return { role, entry };
  }

  /**
   * A tab joined: everything it needs to start (only what changed since
   * `since`, if that is known), and which of its unanswered batches
   * (`pending`) the room has (`landed`).
   */
  async join(conn: Conn, since: number | null, pending: readonly string[] = []) {
    if (this.atCapacity(conn)) {
      return;
    }
    if (this.closed) {
      conn.close(4410, "This scene is gone");
      return;
    }
    this.lastActive = this.now();
    this.joining.set(conn.id, conn);
    // read inside the queue: no batch can land between the state and the join
    await this.serial(async () => {
      if (this.atCapacity(conn)) {
        return; // checked again in the queue: two joins at once can't both take the last place
      }
      const state = await this.current();
      const { elements, full } = await this.startOf(state, since);
      const landed = await this.landedOf(pending);
      // the role as it is now (removed, changed or trashed since the socket opened); then nothing awaits until the tab is in
      const { role, entry } = await this.joinRole(conn);
      if (this.admit(conn, role)) {
        conn.seesAccounts = seesAccounts(entry);
        const seen = atLeast(role, "write") ? elements : withTombstones(elements);
        const people = [...this.conns.values()].map((other) => personFor(conn, other));
        conn.send({ t: "init", seq: state.seq, full, elements: seen, doc: state.doc, landed, you: personFor(conn, conn), people });
        this.conns.set(conn.id, conn);
        this.announce(conn);
      }
    }).finally(() => {
      this.joining.delete(conn.id);
      this.recheck.delete(conn.id);
    });
  }

  /** a tab that joined, to the others: with its account to those who see accounts (each version serialized once) */
  private announce(joined: Conn) {
    const frames = new Map<boolean, { message: unknown; frame: Frame }>();
    for (const conn of this.conns.values()) {
      if (conn.id === joined.id) {
        continue;
      }
      const sees = !!conn.seesAccounts;
      let shared = frames.get(sees);
      if (!shared) {
        const message = { t: "join", person: personFor(conn, joined) };
        shared = { message, frame: frameOf(message) };
        frames.set(sees, shared);
      }
      conn.send(shared.message, shared.frame);
    }
  }

  /** the room has the most sockets it takes (the tab is closed and told why) */
  private atCapacity(conn: Conn) {
    if (this.conns.size < MAX_MEMBER_SOCKETS) {
      return false;
    }
    conn.close(4429, "This scene has the most people it can take right now");
    return true;
  }

  /** what a joining tab gets: the elements changed since `since` when that is known, else all */
  private async startOf(state: SceneState, since: number | null): Promise<{ elements: El[]; full: boolean }> {
    if (since !== null && since <= state.seq) {
      const ids = since === state.seq ? [] : await this.store.changedSince(since);
      if (ids) {
        return { elements: ids.map((id) => state.elements.get(id)).filter((el): el is El => !!el), full: false };
      }
    }
    return { elements: orderedElements(state.elements.values()), full: true };
  }

  /** which of a joining tab's unanswered batches the room has; the others it gave up on (sent again under new ids) */
  private async landedOf(pending: readonly string[]) {
    const landed: string[] = [];
    const now = this.now();
    for (const [id, at] of this.abandoned) {
      if (now - at > ABANDONED_MS) {
        this.abandoned.delete(id);
      }
    }
    const stored = pending.length ? await this.store.landed(pending) : new Set<string>();
    for (const id of pending) {
      if (stored.has(id)) {
        landed.push(id);
      } else {
        this.abandoned.set(id, now); // the tab sends it again under a new id
      }
    }
    return landed;
  }

  /** may the joining tab come in with `role` (closed and told why when not) */
  private admit(conn: Conn, role: JoinRole): role is Role {
    if (!conn.isOpen()) {
      return false; // closed while the scene loaded
    }
    if (this.closed) {
      conn.close(4410, "This scene is gone");
      return false;
    }
    if (role === "signedOut") {
      conn.close(SIGNED_OUT_CLOSE, "Signed out"); // its sign-in ended (sign out everywhere): the tab reconnects only with a session
      return false;
    }
    if (!role) {
      conn.send({ t: "access", role: null });
      conn.close(4403, "You no longer have access to this scene");
      return false;
    }
    conn.person.role = role;
    return true;
  }

  /** the accounts with a tab in the room or joining it (whose access ../api.ts refreshRoles checks again) */
  userIds() {
    return new Set([...this.conns.values(), ...this.joining.values()].map((conn) => conn.person.userId));
  }

  leave(connId: string) {
    if (this.conns.delete(connId)) {
      this.pending.delete(connId);
      this.lastActive = this.now();
      this.broadcast({ t: "leave", id: connId });
    }
  }

  /** cursor, selection, idle state, viewport and previews: not stored, sent to the others in the next tick */
  presence(connId: string, kind: PresenceKind, value: unknown) {
    const conn = this.conns.get(connId);
    if (!conn) {
      return;
    }
    if (!allowed({ role: conn.person.role, signedIn: true }, kind === "agent" ? "msg.state" : `msg.${kind}`)) {
      return;
    }
    if (this.conns.size < 2) {
      return; // nobody to tell
    }
    const entry = this.pending.get(connId) ?? {};
    if (kind === "preview") {
      const previews = (entry.preview as Record<string, El> | undefined) ?? {};
      for (const el of Array.isArray(value) ? value.slice(0, 200) : []) {
        if (el && typeof el === "object" && typeof (el as El).id === "string") {
          previews[(el as El).id] = el as El;
        }
      }
      entry.preview = previews;
    } else {
      entry[kind] = value;
    }
    this.pending.set(connId, entry);
    this.tick ??= setTimeout(() => this.flushPresence(), TICK_MS);
  }

  private flushPresence() {
    this.tick = null;
    if (!this.pending.size) {
      return;
    }
    const updates = [...this.pending.entries()].map(([from, entry]) => ({
      from,
      ...entry,
      ...(entry.preview ? { preview: Object.values(entry.preview as Record<string, El>) } : {}),
    }));
    this.pending.clear();
    const forWriters = presenceFrames(updates);
    // readers and commenters get a deleted element of a preview as a tombstone (as committed changes: broadcastApplied)
    const readerUpdates = updates.map((update) => {
      const preview = update.preview && withTombstones(update.preview);
      return preview === update.preview ? update : { ...update, preview };
    });
    const forReaders = readerUpdates.some((update, i) => update !== updates[i]) ? presenceFrames(readerUpdates) : forWriters;
    for (const conn of this.conns.values()) {
      (atLeast(conn.person.role, "write") ? forWriters : forReaders).sendTo(conn);
    }
  }

  /**
   * someone's access changed: tell their sockets (null: removed, closed).
   * `entry`: their role through their own entry now (undefined: not known,
   * whether they see the others' accounts stays as it is); when that changes,
   * they get everyone in the room again, with or without their accounts.
   */
  setRole(userId: string, role: Role | null, entry?: Role | null) {
    if (role && entry !== undefined) {
      this.setSeesAccounts(userId, seesAccounts(entry));
    }
    for (const conn of this.joining.values()) {
      if (conn.person.userId === userId) {
        this.recheck.add(conn.id); // its join reads its access again before it is in
      }
    }
    for (const conn of this.conns.values()) {
      if (conn.person.userId === userId) {
        if (role === conn.person.role) {
          continue;
        }
        if (role) {
          conn.person.role = role;
          conn.send({ t: "access", role });
        } else {
          conn.send({ t: "access", role: null });
          conn.close(4403, "You no longer have access to this scene");
          this.leave(conn.id);
        }
      }
    }
  }

  /** an account's tabs now (don't) see the others' accounts: they get the others again (a join per person, as the room has them) */
  private setSeesAccounts(userId: string, sees: boolean) {
    for (const conn of this.conns.values()) {
      if (conn.person.userId !== userId || !!conn.seesAccounts === sees) {
        continue;
      }
      conn.seesAccounts = sees;
      for (const other of this.conns.values()) {
        if (other.id !== conn.id) {
          conn.send({ t: "join", person: personFor(conn, other) });
        }
      }
    }
  }

  /** close every socket (shutdown, deletion): tabs reconnect or are told why */
  closeAll(code: number, reason: string) {
    this.closed = true;
    for (const conn of [...this.conns.values(), ...this.joining.values()]) {
      conn.close(code, reason);
    }
    this.conns.clear();
  }

  /** an account's sockets closed (signed out everywhere, deleted): its tabs reconnect, and are refused without a session */
  closeUser(userId: string, code: number, reason: string) {
    for (const conn of [...this.conns.values(), ...this.joining.values()]) {
      if (conn.person.userId === userId) {
        conn.close(code, reason);
        this.joining.delete(conn.id);
        this.leave(conn.id);
      }
    }
  }

  /**
   * A message to every tab but `except`. `forReaders`: the same message for
   * those without the history (Read-only, Comment only), when it differs.
   * Each version is serialized once, for the first tab that gets it.
   */
  broadcast(message: unknown, except?: string, forReaders: unknown = message) {
    let frame: Frame | null = null;
    let readerFrame: Frame | null = null;
    for (const conn of this.conns.values()) {
      if (conn.id === except) {
        continue;
      }
      if (forReaders === message || atLeast(conn.person.role, "write")) {
        frame ??= frameOf(message);
        conn.send(message, frame);
      } else {
        readerFrame ??= frameOf(forReaders);
        conn.send(forReaders, readerFrame);
      }
    }
  }

  /** committed elements to everyone: deleted ones to readers and commenters as tombstones (no content they may not see in the history) */
  private broadcastApplied(message: { elements: El[] } & Record<string, unknown>) {
    const elements = withTombstones(message.elements);
    this.broadcast(message, undefined, elements === message.elements ? message : { ...message, elements });
  }

  get idle() {
    return this.conns.size === 0 && this.joining.size === 0;
  }
}

/** new comments may be dated at most this far from the server's clock (their date orders them) */
export const COMMENT_CLOCK_MS = 10 * 60_000;
/** new comments one change may bring (from a commenter) */
export const MAX_NEW_COMMENTS = 20;

/** one comment a commenter's change adds or changes: refused unless theirs to do; true when it is new */
const checkCommenterComment = (old: any, comment: any, key: string, now: number) => {
  const refusal = commenterRefusal(old, comment, key);
  if (refusal) {
    throw new BatchRefused(`Comment ${comment.id}: ${refusal}`);
  }
  if (old && JSON.stringify(old.done ?? null) !== JSON.stringify(comment.done ?? null) && old.by.key !== key) {
    throw new BatchRefused(`Comment ${comment.id}: only its author or an editor resolves or reopens a thread`);
  }
  if (!old && Math.abs(comment.at - now) > COMMENT_CLOCK_MS) {
    throw new BatchRefused(`Comment ${comment.id}: its date is too far from now`);
  }
  return !old;
};

/** a commenter's change to the comments: none removed, each change theirs, few new ones */
const checkCommentsOnly = (state: SceneState, accepted: Accepted, key: string, now: number) => {
  const before = new Map(commentsOf(state.doc.kurviqComments).map((comment: any) => [comment.id, comment]));
  const after = commentsOf(accepted.doc.kurviqComments) as any[];
  const afterIds = new Set(after.map((comment) => comment.id));
  if ([...before.keys()].some((id) => !afterIds.has(id))) {
    throw new BatchRefused("A change from a commenter can't remove comments");
  }
  let added = 0;
  for (const comment of after) {
    const old = before.get(comment.id);
    if (!old || JSON.stringify(old) !== JSON.stringify(comment)) {
      added += checkCommenterComment(old, comment, key, now) ? 1 : 0;
    }
  }
  if (added > MAX_NEW_COMMENTS) {
    throw new BatchRefused(`At most ${MAX_NEW_COMMENTS} new comments at once`);
  }
};

/**
 * What a role may write: Write everything; Comment only comments (their own,
 * and resolving threads they started; never removing others'); Read-only
 * nothing. Checked on what the change would actually do (`accepted`).
 */
const checkRole = async (state: SceneState, accepted: Accepted, role: Role | null, email: string | null, now: number) => {
  if (atLeast(role, "write")) {
    return;
  }
  const docKeys = Object.keys(accepted.doc);
  if (!accepted.elements.length && !docKeys.length) {
    return; // nothing would change
  }
  if (!atLeast(role, "comment") || !email) {
    throw new BatchRefused("You can only look at this scene");
  }
  if (accepted.elements.length || docKeys.some((key) => key !== "kurviqComments")) {
    throw new BatchRefused("You can only comment on this scene");
  }
  checkCommentsOnly(state, accepted, await authorKey(email), now);
};
