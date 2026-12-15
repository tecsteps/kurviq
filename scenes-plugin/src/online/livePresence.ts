// Live collaboration's pure helpers (./cloudLive.ts): who is in the room as
// Excalidraw's collaborators (cursor, selection, idle state, avatar), the
// viewport a follower takes over, gestures in progress, z-order.

/**
 * a person in the room, as the room names them (online/server/src/live.ts
 * personOf). `account`: the domain of their email, sent only to those who may
 * see members' emails (online/server/src/room/room.ts seesAccounts)
 */
export type RoomPerson = { id: string; userId: string | null; name: string; avatar: string | null; color: string; role: "owner" | "write" | "comment" | "read"; account?: string };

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
  /** an agent worked through their tab lately (their "state" said so) */
  agent?: boolean;
};

/** an agent working through someone's tab, as the room names it (online/server/src/live.ts agentOf) */
export type RoomAgent = { id: string; name: string; color: string };

/** an agent seen in the room: where its cursor is, what it highlights, until when it shows */
export type AgentState = {
  agent: RoomAgent;
  /** the connection of the tab it works through */
  from: string;
  pointer: { x: number; y: number } | null;
  /** the elements it changed (still there), highlighted until `highlightUntil` */
  selection: string[];
  highlightUntil: number;
  until: number;
};

/** an agent (avatar, cursor) shows this long after its last change */
export const AGENT_PRESENCE_MS = 30_000;
/** what it changed stays highlighted this long */
export const AGENT_HIGHLIGHT_MS = 5_000;
/** the longest agent label taken, in UTF-16 units (the room's is at most 52: online/server/src/live.ts AGENT_FIRST_NAME_MAX) */
export const AGENT_NAME_MAX = 80;
/** the most elements an agent's highlight names */
const AGENT_SELECTION_MAX = 200;

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

/** the room's agent field of an "applied" (null: none, or not a valid one) */
const roomAgentOf = (value: unknown): RoomAgent | null => {
  const agent = value as Partial<RoomAgent> | null;
  if (!agent || typeof agent !== "object" || !isText(agent.id, 120) || !isText(agent.name, AGENT_NAME_MAX) || !isText(agent.color, 20)) {
    return null;
  }
  return { id: agent.id, name: agent.name, color: agent.color };
};

type Placed = { id?: unknown; x?: unknown; y?: unknown; width?: unknown; height?: unknown; isDeleted?: unknown };

const finite = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** the middle of the elements' boxes (null: none has a place) */
export const middleOf = (elements: readonly Placed[]) => {
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const el of elements) {
    const [x, y] = [finite(el.x), finite(el.y)];
    if (x === null || y === null) {
      continue;
    }
    const [width, height] = [finite(el.width) ?? 0, finite(el.height) ?? 0];
    minX = Math.min(minX, x, x + width);
    minY = Math.min(minY, y, y + height);
    maxX = Math.max(maxX, x, x + width);
    maxY = Math.max(maxY, y, y + height);
  }
  return Number.isFinite(minX) ? { x: (minX + maxX) / 2, y: (minY + maxY) / 2 } : null;
};

/**
 * An "applied" made by an agent through someone else's tab, as that agent's
 * presence: its cursor in the middle of what it changed (what is left of it),
 * those elements highlighted, for AGENT_PRESENCE_MS. null: not an agent's
 * change, or one of this tab's own (it shows its agent's edits itself).
 */
export const agentPresenceOf = (message: { agent?: unknown; by?: unknown; elements?: unknown }, myId: string | null, now: number): AgentState | null => {
  const agent = roomAgentOf(message.agent);
  const from = typeof message.by === "string" ? message.by : null;
  if (!agent || !from || from === myId) {
    return null;
  }
  const elements = (Array.isArray(message.elements) ? message.elements : []).filter((el): el is Placed => !!el && typeof el === "object");
  const kept = elements.filter((el) => el.isDeleted !== true);
  return {
    agent,
    from,
    pointer: middleOf(kept.length ? kept : elements),
    selection: kept.flatMap((el) => (typeof el.id === "string" ? [el.id] : [])).slice(0, AGENT_SELECTION_MAX),
    highlightUntil: now + AGENT_HIGHLIGHT_MS,
    until: now + AGENT_PRESENCE_MS,
  };
};

/** agents whose highlight is over lose it (they stay until `until`); true: one changed */
export const fadeHighlights = (agents: Iterable<AgentState>, now: number) => {
  let faded = false;
  for (const state of agents) {
    if (state.selection.length && state.highlightUntil <= now) {
      state.selection = [];
      faded = true;
    }
  }
  return faded;
};

/** the agents whose time is up (or whose tab left: `gone`), to be removed */
export const expiredAgents = (agents: ReadonlyMap<string, AgentState>, now: number, gone: string | null = null) =>
  [...agents.entries()].filter(([, state]) => state.until <= now || state.from === gone).map(([id]) => id);

/** the colour the agents' pictures are drawn in (the room's agent colour, online/server/src/live.ts AGENT_COLOR) */
export const AGENT_COLOR = "#7048e8";

/** a colour as it may go into a picture (#rgb … #rrggbbaa), else the agent colour */
const safeColor = (color: string) => (/^#[0-9a-f]{3,8}$/i.test(color) ? color : AGENT_COLOR);

const svgUrl = (svg: string) => `data:image/svg+xml,${encodeURIComponent(svg)}`;

/** a small robot head (antenna, eyes, mouth) in `fg` on `bg`, in a 32 × 32 box */
const robot = (fg: string, bg: string) =>
  `<path d="M16 5.5v4" stroke="${fg}" stroke-width="1.6" stroke-linecap="round"/><circle cx="16" cy="5" r="1.7" fill="${fg}"/>` +
  `<rect x="8" y="9.5" width="16" height="13" rx="4" fill="${fg}"/><rect x="5.5" y="13.5" width="2.5" height="5" rx="1.2" fill="${fg}"/>` +
  `<rect x="24" y="13.5" width="2.5" height="5" rx="1.2" fill="${fg}"/><circle cx="12.5" cy="15.5" r="1.8" fill="${bg}"/>` +
  `<circle cx="19.5" cy="15.5" r="1.8" fill="${bg}"/><rect x="12.5" y="19" width="7" height="1.4" rx=".7" fill="${bg}"/>`;

/** an agent's picture: a robot in its colour (an inline SVG: no request leaves the page) */
export const agentAvatarUrl = (color: string) => {
  const bg = safeColor(color);
  return svgUrl(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="${bg}"/>${robot("#fff", bg)}</svg>`);
};

const XML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

/** the first letter of a name, as Excalidraw's avatar shows it (clients.ts getNameInitial) */
const initialOf = (name: string) => {
  const first = name.trim().codePointAt(0);
  return first === undefined ? "?" : String.fromCodePoint(first).toUpperCase();
};

/**
 * The picture of a person an agent is working through: their initial in their
 * colour with a robot badge (an inline SVG; their photo can't be drawn into
 * it without fetching it, so the marked avatar has the initial instead).
 */
export const agentWorkingAvatarUrl = (name: string, color: string) => {
  const bg = safeColor(color);
  const initial = initialOf(name).replaceAll(/[&<>"']/g, (char) => XML_ESCAPES[char]);
  const badge = `<g transform="translate(17 17) scale(.47)"><circle cx="16" cy="16" r="16" fill="${AGENT_COLOR}" stroke="#fff" stroke-width="3"/>${robot("#fff", AGENT_COLOR)}</g>`;
  return svgUrl(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="${bg}"/>` +
      `<text x="13.5" y="19.5" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="13" font-weight="700" fill="#fff">${initial}</text>${badge}</svg>`,
  );
};

/** what is added to the name of someone an agent is working through */
export const AGENT_WORKING_LABEL = "agent working here";

/**
 * A person's name as the others see it: with their account when the room sent
 * it (only to those who may see members' emails: online/server/src/room/room.ts
 * seesAccounts), and "agent working here" while an agent works through their tab.
 */
export const personLabel = (person: Pick<RoomPerson, "name" | "account">, agentWorking = false) =>
  [person.name, person.account, agentWorking ? AGENT_WORKING_LABEL : null].filter((part) => !!part).join(" · ");

/** a person's picture: theirs; while an agent works through their tab, their initial with the robot badge */
const personAvatar = (person: RoomPerson, agentWorking: boolean) => (agentWorking ? agentWorkingAvatarUrl(person.name, person.color) : (person.avatar ?? undefined));

/** an agent as Excalidraw's collaborator: its own avatar (a robot), name, cursor and highlight */
const agentCollaborator = (state: AgentState) => ({
  id: state.agent.id,
  socketId: state.agent.id,
  username: state.agent.name,
  avatarUrl: agentAvatarUrl(state.agent.color),
  color: { background: state.agent.color, stroke: state.agent.color },
  userState: "active",
  selectedElementIds: Object.fromEntries(state.selection.map((id) => [id, true])),
  ...(state.pointer ? { pointer: { x: state.pointer.x, y: state.pointer.y, tool: "pointer" }, button: "up" } : {}),
});

/**
 * Excalidraw's collaborators (types.ts Collaborator), keyed by connection:
 * this tab's own first, agents last. `meWorking`: an agent works through this
 * tab (its own avatar gets the marker too).
 */
export const collaboratorsOf = (me: RoomPerson | null, others: Iterable<PersonState>, myState: IdleState, agents: Iterable<AgentState> = [], meWorking = false) => {
  const map = new Map<string, Record<string, unknown>>();
  if (me) {
    map.set(me.id, {
      id: me.userId ?? me.id,
      socketId: me.id,
      username: personLabel(me, meWorking),
      avatarUrl: personAvatar(me, meWorking),
      color: { background: me.color, stroke: me.color },
      isCurrentUser: true,
      userState: myState,
    });
  }
  for (const other of others) {
    const { person, pointer } = other;
    const working = other.agent === true;
    map.set(person.id, {
      id: person.userId ?? person.id,
      socketId: person.id,
      username: personLabel(person, working),
      avatarUrl: personAvatar(person, working),
      color: { background: person.color, stroke: person.color },
      userState: other.state ?? "active",
      selectedElementIds: Object.fromEntries((other.selection ?? []).map((id) => [id, true])),
      ...(pointer && !pointer.gone && other.state !== "away" ? { pointer: { x: pointer.x, y: pointer.y, tool: pointer.tool }, button: pointer.button } : {}),
    });
  }
  for (const agent of agents) {
    map.set(agent.agent.id, agentCollaborator(agent));
  }
  return map;
};

/**
 * This tab's "state" for the room: its idle state and whether an agent works
 * through it (the room passes `agent` on, online/server/src/live.ts
 * presenceOf); `key`: what it says, to send it only when that changes.
 */
export const stateMessage = (state: IdleState, agentWorking: boolean) => ({ message: { t: "state", s: state, agent: agentWorking }, key: `${state}${agentWorking ? ":agent" : ""}` });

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

/** the image ids of elements that need their bytes (not in `have`): any live element's fileId, as the server reads it (scenesJson.ts liveFileIdOf) */
export const missingFiles = (elements: readonly { type?: unknown; fileId?: unknown; isDeleted?: boolean }[], have: (id: string) => boolean) => {
  const ids = new Set<string>();
  for (const el of elements) {
    if (typeof el.fileId === "string" && !el.isDeleted && !have(el.fileId)) {
      ids.add(el.fileId);
    }
  }
  return [...ids];
};

/** the first reconnects come quickly (a server restart takes seconds): about 0.5 s, 1 s, 2 s */
const QUICK_RETRIES = 3;

/**
 * Reconnect delay: the first few quickly (about 0.5 s, 1 s, 2 s, ±25 %), then
 * 2–4 s twice (a restart that takes a few seconds), then doubling up to 30 s,
 * with jitter (so a restarted server isn't hit by everyone at once).
 */
export const backoff = (attempt: number, random: () => number = Math.random) => { // NOSONAR S2245: jitter for reconnects, not security relevant
  if (attempt <= QUICK_RETRIES) {
    const quick = 500 * 2 ** Math.max(0, attempt - 1);
    return Math.round(quick * (0.75 + random() * 0.5));
  }
  const base = Math.min(30_000, 4_000 * 2 ** Math.min(Math.max(0, attempt - QUICK_RETRIES - 2), 3));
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

/**
 * At most one value every `ms`, the latest wins (this tab's cursor): a value
 * offered too soon waits and goes when the time is up, so the last of a burst
 * (where the mouse stopped) is never lost. `send` answers whether it went;
 * only then does the next wait start. `cancel` drops a waiting value.
 */
export class LatestEvery<T> {
  private lastAt = -Infinity;
  private waiting: { value: T } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly ms: number,
    private readonly send: (value: T) => boolean,
    private readonly now: () => number = Date.now,
  ) {}

  offer(value: T) {
    this.waiting = { value };
    const wait = this.ms - (this.now() - this.lastAt);
    if (wait <= 0) {
      this.flush();
      return;
    }
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, wait);
  }

  cancel() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.waiting = null;
  }

  private flush() {
    const waiting = this.waiting;
    this.waiting = null;
    if (waiting && this.send(waiting.value)) {
      this.lastAt = this.now();
    }
  }
}
