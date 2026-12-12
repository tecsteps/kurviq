// A group commit (concept "Protocol"): a change too large for one live
// update (a big paste with its frame and bindings) comes in parts, each an
// update with `part: {group, n, of}`. A connection stages the parts in memory,
// in order; the last one makes the whole group ONE batch (id = the group's
// id), applied or refused together by the room. Nothing of a group lands
// before all of it does.
//
// A staged group is dropped (the tab is told, `refused` with retry, and sends
// the whole group again) when a part comes out of order or twice, when a part
// of another group starts, or after GROUP.idleMs without its next part; it is
// dropped silently when the socket closes. Its staged bytes count against the
// room's write budget (./queueLimits.ts) while they wait (`GroupBudget`).

import { LIMITS } from "./core";

import type { Batch, Doc, ElementChange } from "./core";
import type { RoomBusy } from "./queueLimits";

export const GROUP = {
  /** the most parts a group may have */
  maxParts: 1_000,
  /** the most bytes of messages a group may stage (a whole scene's elements with the parts' overhead fit) */
  maxBytes: 32 * 1024 * 1024,
  /** a group without its next part this long is dropped */
  idleMs: 60_000,
};

export type Part = { group: string; n: number; of: number };

/** a group (or a part of one) that won't be committed: the tab is told (`retry`: send the whole group again; `busy`: later) */
export type Dropped = { group: string; reason: string; retry: boolean; busy?: boolean };

/** where a group's staged bytes are counted (the room: ./room.ts hold, release) */
export interface GroupBudget {
  /** `bytes` more staged unless the queue is full (`own`: the group's bytes staged already) */
  hold(bytes: number, own: number): RoomBusy | null;
  release(bytes: number): void;
}

const ID_RE = /^[\w.:-]{1,80}$/;

const isCount = (value: unknown, min: number, max: number): value is number => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

/** an update's `part` (null: not a part of a group); a malformed one is refused (`invalid`) */
export const partOf = (value: unknown): Part | null | "invalid" => {
  if (value === undefined) {
    return null;
  }
  const { group, n, of } = (value ?? {}) as Record<string, unknown>;
  if (typeof group !== "string" || !ID_RE.test(group) || !isCount(of, 1, GROUP.maxParts) || !isCount(n, 1, of)) {
    return "invalid";
  }
  return { group, n, of };
};

/** the parts' docs as one: later parts' fields win, the scene settings key by key */
export const mergePartDoc = (staged: Doc, doc: Doc | undefined): Doc => {
  if (!doc || typeof doc !== "object") {
    return staged;
  }
  const merged: Doc = { ...staged, ...doc };
  if (staged.appState && doc.appState) {
    merged.appState = { ...staged.appState, ...doc.appState };
  }
  return merged;
};

/** what a part did: the groups dropped, staged (more parts to come), or the group complete as one batch (`held`: its staged bytes) */
export type Added = { dropped: Dropped[]; staged?: boolean; complete?: { batch: Batch; held: number } };

type Staged = { id: string; of: number; next: number; elements: ElementChange[]; doc: Doc; bytes: number };

/** the group being staged on one connection (one at a time) */
export class GroupStage {
  private current: Staged | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly budget: GroupBudget,
    /** a group dropped after GROUP.idleMs without its next part */
    private readonly onIdle: (dropped: Dropped) => void,
    private readonly idleMs = GROUP.idleMs,
  ) {}

  /** the staged group dropped (only if it is `group`, when given): its bytes released; what the tab is told (null: nothing staged) */
  drop(reason: string, { group, retry = true, busy }: { group?: string; retry?: boolean; busy?: boolean } = {}): Dropped | null {
    const current = this.current;
    if (!current || (group !== undefined && current.id !== group)) {
      return null;
    }
    this.current = null;
    this.stopTimer();
    this.budget.release(current.bytes);
    return { group: current.id, reason, retry, ...(busy ? { busy } : {}) };
  }

  /**
   * A part in (of `bytes`, its message's size). Answers what was dropped
   * (the tab is told each), and `complete`: the whole group as one batch
   * when this was its last part; its earlier parts' bytes (`held`) stay
   * counted until the room's write releases them (./room.ts submit).
   */
  add(part: Part, batch: Batch, bytes: number): Added {
    const dropped: Dropped[] = [];
    if (this.current && this.current.id !== part.group) {
      dropped.push(this.drop("Another group of changes started before this one was complete")!);
    }
    const refusal = partRefusal(this.current, part, batch, bytes);
    if (refusal) {
      dropped.push(this.drop(refusal.reason, { retry: refusal.retry }) ?? { group: part.group, ...refusal });
      return { dropped };
    }
    const staged = (this.current ??= { id: part.group, of: part.of, next: 1, elements: [], doc: {}, bytes: 0 });
    if (part.n < part.of) {
      const busy = this.budget.hold(bytes, staged.bytes);
      if (busy) {
        dropped.push(this.drop(busy.message, { busy: true })!);
        return { dropped };
      }
      staged.bytes += bytes;
    }
    for (const change of batch.elements ?? []) {
      staged.elements.push(change);
    }
    staged.doc = mergePartDoc(staged.doc, batch.doc);
    staged.next += 1;
    if (part.n < part.of) {
      this.restartTimer();
      return { dropped, staged: true };
    }
    this.current = null;
    this.stopTimer();
    return { dropped, complete: { batch: { id: staged.id, elements: staged.elements, doc: staged.doc }, held: staged.bytes } };
  }

  private restartTimer() {
    this.stopTimer();
    this.timer = setTimeout(() => {
      const dropped = this.drop("The next part of this group of changes didn't come in time");
      if (dropped) {
        this.onIdle(dropped);
      }
    }, this.idleMs);
    this.timer.unref?.();
  }

  private stopTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/** why a part can't be staged (null: it can); `retry`: the whole group may come again */
const partRefusal = (current: Staged | null, part: Part, batch: Batch, bytes: number): { reason: string; retry: boolean } | null => {
  const expected = current ? current.next : 1;
  if (part.n !== expected || (current && current.of !== part.of)) {
    return { reason: "The parts of a group of changes came out of order or twice", retry: true };
  }
  if (!ID_RE.test(String(batch?.id)) || (batch.elements !== undefined && !Array.isArray(batch.elements))) {
    return { reason: "A part of a group of changes is not valid", retry: false };
  }
  if ((current?.elements.length ?? 0) + (batch.elements?.length ?? 0) > LIMITS.elementsPerScene) {
    return { reason: `Too many elements in one group of changes (at most ${LIMITS.elementsPerScene.toLocaleString("en")})`, retry: false };
  }
  if ((current?.bytes ?? 0) + bytes > GROUP.maxBytes) {
    return { reason: "This group of changes is too large", retry: false };
  }
  return null;
};
