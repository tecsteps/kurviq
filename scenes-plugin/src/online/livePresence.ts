// Live collaboration's pure helpers (./cloudLive.ts): who is in the room as
// Excalidraw's collaborators (cursor, selection, idle state, avatar), the
// viewport a follower takes over, gestures in progress, z-order.

/** a person in the room, as the room names them (online/server/src/live.ts personOf) */
export type RoomPerson = { id: string; userId: string | null; name: string; avatar: string | null; color: string; role: "owner" | "write" | "comment" | "read" };

export type RoomPointer = { x: number; y: number; tool: "pointer" | "laser"; button: "up" | "down"; gone?: boolean };

/** the visible part of someone's canvas: scene coordinates of its top left, its size in scene units, its zoom */
export type RoomViewport = { x: number; y: number; width: number; height: number; zoom: number };

export type IdleState = "active" | "idle" | "away";

/** what the room told about someone (presence updates), kept per connection */
export type PersonState = {
  person: RoomPerson;
  pointer?: RoomPointer | null;
  selection?: string[];
  state?: IdleState;
  viewport?: RoomViewport;
};

/** Excalidraw's collaborators (types.ts Collaborator), keyed by connection: this tab's own first */
export const collaboratorsOf = (me: RoomPerson | null, others: Iterable<PersonState>, myState: IdleState) => {
  const map = new Map<string, Record<string, unknown>>();
  if (me) {
    map.set(me.id, {
      id: me.userId ?? me.id,
      socketId: me.id,
      username: me.name,
      avatarUrl: me.avatar ?? undefined,
      color: { background: me.color, stroke: me.color },
      isCurrentUser: true,
      userState: myState,
    });
  }
  for (const other of others) {
    const { person, pointer } = other;
    map.set(person.id, {
      id: person.userId ?? person.id,
      socketId: person.id,
      username: person.name,
      avatarUrl: person.avatar ?? undefined,
      color: { background: person.color, stroke: person.color },
      userState: other.state ?? "active",
      selectedElementIds: Object.fromEntries((other.selection ?? []).map((id) => [id, true])),
      ...(pointer && !pointer.gone && other.state !== "away" ? { pointer: { x: pointer.x, y: pointer.y, tool: pointer.tool }, button: pointer.button } : {}),
    });
  }
  return map;
};

type View = { scrollX: number; scrollY: number; zoom: { value: number }; width: number; height: number };

/** this tab's visible part of the canvas */
export const viewportOf = (view: View): RoomViewport => ({
  x: -view.scrollX,
  y: -view.scrollY,
  width: view.width / view.zoom.value,
  height: view.height / view.zoom.value,
  zoom: view.zoom.value,
});

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** the scroll and zoom that show what `viewport` shows, in a canvas of `width` × `height` (centred, all of it visible) */
export const followView = (viewport: RoomViewport, width: number, height: number) => {
  const fit = Math.min(width / Math.max(1, viewport.width), height / Math.max(1, viewport.height));
  const zoom = clamp(Number.isFinite(fit) && fit > 0 ? fit : viewport.zoom, 0.1, 30);
  const centerX = viewport.x + viewport.width / 2;
  const centerY = viewport.y + viewport.height / 2;
  return { zoom, scrollX: width / (2 * zoom) - centerX, scrollY: height / (2 * zoom) - centerY };
};

const sameViewport = (a: RoomViewport | null, b: RoomViewport) =>
  !!a && Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5 && a.zoom === b.zoom;

/** the viewport to send now (null: the same as sent last) */
export const viewportChange = (last: RoomViewport | null, now: RoomViewport) => (sameViewport(last, now) ? null : now);

type GestureState = {
  newElement?: { id: string } | null;
  resizingElement?: { id: string } | null;
  editingTextElement?: { id: string } | null;
  multiElement?: { id: string } | null;
  selectedElementsAreBeingDragged?: boolean;
  isResizing?: boolean;
  isRotating?: boolean;
  selectedElementIds?: Record<string, boolean>;
};

/**
 * The elements the user is drawing, dragging, resizing or typing in right
 * now (empty: no gesture). They go to the others as previews, and into a
 * batch when the gesture ends; the room's changes don't replace them meanwhile.
 */
export const gestureIds = (state: GestureState): Set<string> => {
  const ids = new Set<string>();
  for (const el of [state.newElement, state.resizingElement, state.editingTextElement, state.multiElement]) {
    if (el?.id) {
      ids.add(el.id);
    }
  }
  if (state.selectedElementsAreBeingDragged || state.isResizing || state.isRotating) {
    for (const [id, selected] of Object.entries(state.selectedElementIds ?? {})) {
      if (selected) {
        ids.add(id);
      }
    }
  }
  return ids;
};

/** z-order: by fractional index, then id (the room's order, room/core.ts orderedElements) */
export const byIndex = (a: { id: string; index?: string | null }, b: { id: string; index?: string | null }) => {
  const [x, y] = [a.index ?? "", b.index ?? ""];
  if (x === y) {
    if (a.id === b.id) {
      return 0;
    }
    return a.id < b.id ? -1 : 1;
  }
  return x < y ? -1 : 1;
};

/** the image ids of elements that need their bytes (not in `have`) */
export const missingFiles = (elements: readonly { type?: unknown; fileId?: unknown; isDeleted?: boolean }[], have: (id: string) => boolean) => {
  const ids = new Set<string>();
  for (const el of elements) {
    if (el.type === "image" && typeof el.fileId === "string" && !el.isDeleted && !have(el.fileId)) {
      ids.add(el.fileId);
    }
  }
  return [...ids];
};

/** reconnect delay: doubles up to 30 s, with jitter (so a restarted server isn't hit by everyone at once) */
export const backoff = (attempt: number, random: () => number = Math.random) => { // NOSONAR S2245: jitter for reconnects, not security relevant
  const base = Math.min(30_000, 500 * 2 ** Math.min(attempt, 6));
  return Math.round(base / 2 + random() * (base / 2));
};

/** the WebSocket URL of a scene's room (same origin as the page) */
export const liveUrl = (location: { protocol: string; host: string }, sceneId: string) =>
  `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/scenes/${encodeURIComponent(sceneId)}/live`;

/** close codes after which the tab does not reconnect (online/server: scene gone, no access, too old) */
export const FINAL_CLOSE = new Map<number, string>([
  [4410, "This scene is gone"],
  [4403, "You no longer have access to this scene"],
  [4426, "Kurviq was updated"],
]);

/** what the scene's live chip is told (./cloudLive.ts LiveView) */
export type ChipView = { status: "off" | "connecting" | "live" | "reconnecting" | "offline"; others: number; waiting: number; readOnly: string | null; notice: string | null; reload: boolean };

const changes = (n: number) => (n === 1 ? "1 change waiting" : `${n} changes waiting`);

/** the chip's words (null: nothing to show) */
export const liveChipText = (view: ChipView): string | null => {
  if (view.reload) {
    return "Kurviq was updated";
  }
  if (view.notice && view.status === "off") {
    return view.notice;
  }
  if (view.readOnly) {
    return view.readOnly;
  }
  switch (view.status) {
    case "live":
      return view.others ? `Live · ${view.others} here` : null;
    case "connecting":
      return null;
    case "reconnecting":
      return view.waiting ? `Reconnecting · ${changes(view.waiting)}` : "Reconnecting…";
    case "offline":
      return view.waiting ? `Offline · ${changes(view.waiting)}` : "Offline";
    default:
      return null;
  }
};


/**
 * A token bucket for this tab's presence messages (cursor, selection,
 * viewport, preview, idle state): at most `perSecond` on average, `burst` at
 * once. The room closes a socket that sends more than 60 messages a second
 * (online/server/src/live.ts), batches included: presence stays well under.
 */
export class RateBudget {
  private tokens: number;
  private at: number;

  constructor(
    private readonly perSecond: number,
    private readonly burst: number,
    now: number,
  ) {
    this.tokens = burst;
    this.at = now;
  }

  /** one message may go now (and is counted) */
  take(now: number) {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1_000) * this.perSecond);
    this.at = now;
    if (this.tokens < 1) {
      return false;
    }
    this.tokens -= 1;
    return true;
  }
}
