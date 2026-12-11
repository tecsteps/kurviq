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
import { applyBatch, batchOfScene, BatchRefused, orderedElements } from "./core";
import { writeBudget } from "./queueLimits";

import type { Role } from "../store";
import type { Accepted, Batch, Doc, El, SceneState } from "./core";
import type { Waiting, WriteBudget } from "./queueLimits";

export const PROTOCOL = 1;
/** the oldest protocol a tab may still speak (an old PWA bundle older than this is asked to reload) */
export const OLDEST_PROTOCOL = 1;

/** what a tab tells the others without storing it */
export type PresenceKind = "pointer" | "selection" | "state" | "preview" | "viewport";

export type Person = { id: string; userId: string | null; name: string; avatar: string | null; color: string; role: Role };

export interface Conn {
  readonly id: string;
  readonly person: Person;
  /** the account's email (comment ownership), null for guests */
  readonly email: string | null;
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

/** a message as one shared frame (every tab gets the same bytes, no copy per tab) */
export const frameOf = (message: unknown): Frame => Buffer.from(JSON.stringify(message));

/**
 * One presence message for a tab: the others' updates, each serialized once
 * per tick (`parts`, by index), joined as JSON.stringify would write them.
 */
export const presenceFrame = (parts: readonly string[]) => `{"t":"presence","updates":[${parts.join(",")}]}`;

/**
 * An agent working through a person's tab, as the others see it: named after
 * that person by the server (../live.ts agentOf), never by the tab.
 */
export type RoomAgent = { id: string; name: string; color: string };

export type Submitter = {
  by: string | null;
  role: Role | null;
  email: string | null;
  kind?: "user" | "agent" | "import" | "restore";
  origin?: string;
  /** the change is an agent's, made through the sending tab: the others see it as that agent (cursor, highlight) */
  agent?: RoomAgent;
};

/** a whole-scene save based on an older version: the current one is `seq` */
export class StaleBase extends Error {
  constructor(readonly seq: number) {
    super("The scene changed in the meantime");
  }
}

/** what the room needs from the outside: storage and the clock */
export interface RoomStore {
  load(): Promise<SceneState>;
  commit(args: { expected: number; accepted: Accepted; doc: Doc; by: string | null; kind: "user" | "agent" | "import" | "restore"; batchId: string }): Promise<number>;
  seqOfBatch(batchId: string): Promise<number | null>;
  /** ids of elements changed after `since` (null: too old, send everything) */
  changedSince(since: number): Promise<string[] | null>;
  /** a change was committed as `seq` (the public snapshot follows, ../publicSnapshot.ts) */
  committed?(seq: number): void;
  /**
   * A person's access as the database has it now (../access.ts): their role
   * (null: none) and whether the scene is in the trash (or gone). Asked when a
   * tab joins and before every commit, so a removal or a trash always wins
   * over a socket opened, or a change queued, before it.
   */
  access?(userId: string | null): Promise<{ role: Role | null; trashed: boolean }>;
}

export type SubmitResult = { seq: number; accepted: Accepted | null; duplicate?: boolean };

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
    this.broadcast({ t: "applied", seq: state.seq, by: null, batch: lost.batchId, elements, doc: state.doc });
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
  private write<T>(bytes: number, fn: () => Promise<T>): Promise<T> {
    const busy = this.budget.refusal(this.waiting, bytes);
    if (busy) {
      return Promise.reject(busy);
    }
    this.waiting.batches += 1;
    this.waiting.bytes += bytes;
    this.budget.add(1, bytes);
    return this.serial(fn).finally(() => {
      this.waiting.batches -= 1;
      this.waiting.bytes -= bytes;
      this.budget.add(-1, bytes);
    });
  }

  /**
   * One batch into the scene: reconciled on a copy of the state, checked
   * against the role, committed, then swapped in and broadcast. A batch id
   * seen before answers with its seq. Refused with a RoomBusy (nothing
   * stored, send it again later) when too much waits (`write`).
   */
  submit(batch: Batch, who: Submitter, bytes = 0): Promise<SubmitResult> {
    return this.write(bytes, async () => {
      const known = await this.known(batch?.id);
      if (known) {
        return known;
      }
      if (this.abandoned.has(batch.id)) {
        throw new BatchRefused("This change was sent again under a new id");
      }
      return this.apply(batch, await this.current(), who);
    });
  }

  /**
   * A whole scene (a save from a tab, an agent, an import): turned into a
   * batch against the state at that moment, inside the queue, so no live
   * change can land in between. `base`: the seq the content is based on
   * (undefined: overwrite); another one throws a StaleBase with the current.
   */
  submitWhole(scene: Parameters<typeof batchOfScene>[1], batchId: string, base: string | undefined, who: Submitter, bytes = 0): Promise<SubmitResult> {
    return this.write(bytes, async () => {
      const known = await this.known(batchId);
      if (known) {
        return known;
      }
      const state = await this.current();
      if (base !== undefined && base !== String(state.seq)) {
        throw new StaleBase(state.seq);
      }
      // a commenter's copy may be older than the scene: from it only the comments are taken
      const taken = atLeast(who.role, "write") ? scene : { kurviqComments: scene.kurviqComments ?? [] };
      const batch = batchOfScene(state, taken, batchId);
      if (taken !== scene) {
        batch.elements = [];
      }
      return this.apply(batch, state, who);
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
    this.broadcast({ t: "applied", seq, by: origin ?? null, batch: batch.id, elements: accepted.elements, doc: accepted.doc, ...(agent ? { agent } : {}) });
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
    const now = await this.store.access(who.by);
    if (now.trashed) {
      throw new BatchRefused("This scene is in the trash");
    }
    if (who.by === null) {
      return who.role; // the server's own changes (no person)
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
  private async joinRole(conn: Conn): Promise<Role | null> {
    if (!this.store.access || !conn.person.userId) {
      return conn.person.role;
    }
    let role: Role | null;
    do {
      this.recheck.delete(conn.id);
      const now = await this.store.access(conn.person.userId); // NOSONAR S9382: read again only when it changed meanwhile
      role = now.role;
    } while (this.recheck.has(conn.id));
    return role;
  }

  /**
   * A tab joined: everything it needs to start (only what changed since
   * `since`, if that is known), and which of its unanswered batches
   * (`pending`) the room has (`landed`).
   */
  async join(conn: Conn, since: number | null, pending: readonly string[] = []) {
    const memberSockets = [...this.conns.values()].filter((other) => other.person.userId).length;
    if (conn.person.userId && memberSockets >= MAX_MEMBER_SOCKETS) {
      conn.close(4429, "This scene has the most people it can take right now");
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
      const state = await this.current();
      const { elements, full } = await this.startOf(state, since);
      const landed = await this.landedOf(pending);
      // the role as it is now (removed, changed or trashed since the socket opened); then nothing awaits until the tab is in
      const role = await this.joinRole(conn);
      if (this.admit(conn, role)) {
        conn.send({ t: "init", seq: state.seq, full, elements, doc: state.doc, landed, you: conn.person, people: [...this.conns.values()].map((other) => other.person) });
        this.conns.set(conn.id, conn);
        this.broadcast({ t: "join", person: conn.person }, conn.id);
      }
    }).finally(() => {
      this.joining.delete(conn.id);
      this.recheck.delete(conn.id);
    });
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
    for (const id of pending) {
      if ((await this.store.seqOfBatch(id)) !== null) { // NOSONAR S9382: one id at a time, at most 200
        landed.push(id);
      } else {
        this.abandoned.set(id, now); // the tab sends it again under a new id
      }
    }
    return landed;
  }

  /** may the joining tab come in with `role` (closed and told why when not) */
  private admit(conn: Conn, role: Role | null) {
    if (!conn.isOpen()) {
      return false; // closed while the scene loaded
    }
    if (this.closed) {
      conn.close(4410, "This scene is gone");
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
    return new Set([...this.conns.values(), ...this.joining.values()].flatMap((conn) => (conn.person.userId ? [conn.person.userId] : [])));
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
    if (!allowed({ role: conn.person.role, signedIn: !!conn.person.userId }, `msg.${kind}`)) {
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
    // each update is serialized once, not once per tab that gets it
    const parts = updates.map((update) => JSON.stringify(update));
    let toAll: Frame | null = null; // the frame of a tab that sent nothing this tick: the same for all of them
    for (const conn of this.conns.values()) {
      const mine = updates.findIndex((update) => update.from === conn.id);
      if (mine === -1) {
        toAll ??= Buffer.from(presenceFrame(parts));
        conn.send({ t: "presence", updates }, toAll);
      } else if (updates.length > 1) {
        conn.send({ t: "presence", updates: updates.filter((_, i) => i !== mine) }, presenceFrame(parts.filter((_, i) => i !== mine)));
      }
    }
  }

  /** someone's access changed: tell their sockets (null: removed, closed) */
  setRole(userId: string, role: Role | null) {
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

  /** close every socket (shutdown, deletion): tabs reconnect or are told why */
  closeAll(code: number, reason: string) {
    this.closed = true;
    for (const conn of [...this.conns.values(), ...this.joining.values()]) {
      conn.close(code, reason);
    }
    this.conns.clear();
  }

  broadcast(message: unknown, except?: string) {
    let frame: Frame | null = null; // serialized once, for the first tab that gets it
    for (const conn of this.conns.values()) {
      if (conn.id !== except) {
        frame ??= frameOf(message);
        conn.send(message, frame);
      }
    }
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
