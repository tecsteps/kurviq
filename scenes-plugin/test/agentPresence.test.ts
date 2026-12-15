// An agent's edits in a cloud scene's room (online/server/src/live.ts agentOf,
// room/room.ts; the tab's side in src/online/livePresence.ts and cloudLive.ts):
// a batch marked `agent` is stored as an agent's, and the others get its
// "applied" with the agent named by the server after the sender ("Agent (for
// Fabian)"), never by the tab. The others show it as a collaborator of its own
// (cursor in the middle of its change, highlight) for a few seconds.
import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import { saveWhole } from "../../online/server/src/api";
import { parseSceneJson } from "../../online/server/src/scenesJson";
import { AGENT_COLOR, agentOf, attachSocket, personOf, restAgentOf } from "../../online/server/src/live";
import { Room } from "../../online/server/src/room/room";
import { AGENT_HIGHLIGHT_MS, AGENT_PRESENCE_MS, agentAvatarUrl, agentPresenceOf, collaboratorsOf, expiredAgents, middleOf } from "../src/online/livePresence";

import type { RoomStore } from "../../online/server/src/room/room";
import type { El, SceneState } from "../../online/server/src/room/core";
import type { AgentState } from "../src/online/livePresence";

const rect = (id: string, x = 0, version = 1): El => ({ id, type: "rectangle", x, y: 0, width: 10, height: 10, version, versionNonce: version, index: `a${id}`, strokeColor: "#000" });

/** a room's storage in memory: the kinds it was asked to commit */
const memoryStore = (role: "write" | "read" = "write") => {
  const state: SceneState = { seq: 1, elements: new Map([["a", rect("a")]]), doc: {} };
  const kinds: string[] = [];
  const store: RoomStore = {
    load: async () => ({ seq: state.seq, elements: new Map(state.elements), doc: state.doc }),
    commit: async ({ kind }) => {
      kinds.push(kind);
      state.seq += 1;
      return state.seq;
    },
    seqOfBatch: async () => null,
    landed: async () => new Set<string>(),
    changedSince: async () => [],
    access: async (userId) => ({ role: userId ? role : null, trashed: false }),
  };
  return { store, kinds };
};

/** a WebSocket as the ws package has it, enough for attachSocket */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: any[] = [];
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
  say(message: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const fabian = { id: "u-f", email: "fabian@example.com", name: "Fabian Wesner", avatar: null };
const anna = { id: "u-a", email: "anna@example.com", name: "Anna", avatar: null };

/** two tabs in one room: Fabian's (where the agent works) and Anna's */
const twoTabs = async () => {
  const { store, kinds } = memoryStore();
  const room = new Room("s", store);
  const mine = new FakeSocket();
  const theirs = new FakeSocket();
  const me = attachSocket(() => room, mine as any, fabian, "write", 1_000);
  attachSocket(() => room, theirs as any, anna, "write", 1_000);
  mine.say({ t: "hello", v: 1 });
  theirs.say({ t: "hello", v: 1 });
  await settle();
  return { mine, theirs, me, kinds, room };
};

const update = (id: string, agent?: unknown) => ({ t: "update", batch: { id, elements: [{ el: rect("a", 40, 2), base: 1, fields: ["x"] }] }, ...(agent === undefined ? {} : { agent }) });

describe("the room: an agent's change", () => {
  it("names the agent after the person, as the server knows them", () => {
    const person = personOf("c1", { ...fabian } as any, "write");
    expect(agentOf(person)).toEqual({ id: "c1:agent", name: "Agent (for Fabian)", color: AGENT_COLOR });
    expect(agentOf({ ...person, name: "  " }).name).toBe("Agent (for someone)");
    expect(agentOf({ ...person, name: "x".repeat(100) }).name).toHaveLength("Agent (for )".length + 40);
    // astral characters (2 UTF-16 units each): cut by UTF-16 length, never half a character; the tab takes it
    const astral = agentOf({ ...person, name: "😀".repeat(30) });
    expect(astral.name).toBe(`Agent (for ${"😀".repeat(20)})`);
    expect(agentPresenceOf({ agent: astral, by: "c1", elements: [] }, "c2", 0)?.agent.name).toBe(astral.name);
    expect(agentOf({ ...person, name: `${"x".repeat(39)}😀` }).name).toBe(`Agent (for ${"x".repeat(39)})`);
  });

  it("is stored as an agent's and fanned out to the others with the agent", async () => {
    const { mine, theirs, me, kinds } = await twoTabs();
    mine.say(update("b-agent", true));
    await settle();
    expect(kinds).toEqual(["agent"]);
    const applied = theirs.sent.find((message) => message.t === "applied");
    expect(applied).toMatchObject({ by: me.id, batch: "b-agent", agent: { id: `${me.id}:agent`, name: "Agent (for Fabian)", color: AGENT_COLOR } });
    expect(mine.sent.find((message) => message.t === "applied")?.agent?.name).toBe("Agent (for Fabian)");
  });

  it("a person's own change carries no agent", async () => {
    const { mine, theirs, kinds } = await twoTabs();
    mine.say(update("b-user"));
    await settle();
    expect(kinds).toEqual(["user"]);
    expect(theirs.sent.find((message) => message.t === "applied")).not.toHaveProperty("agent");
  });

  it("only takes `agent: true`: a tab can't name the agent (or someone else) itself", async () => {
    const { mine, theirs, kinds } = await twoTabs();
    mine.say(update("b-forged", { id: "x", name: "Agent (for Anna)", color: "#000" }));
    await settle();
    expect(kinds).toEqual(["user"]);
    expect(theirs.sent.find((message) => message.t === "applied")).not.toHaveProperty("agent");
  });

  it("a reader's tab can't send an agent's change either", async () => {
    const { store, kinds } = memoryStore("read");
    const room = new Room("s", store);
    const ws = new FakeSocket();
    attachSocket(() => room, ws as any, fabian, "read", 1_000);
    ws.say({ t: "hello", v: 1 });
    await settle();
    ws.say(update("b-read", true));
    await settle();
    expect(kinds).toEqual([]);
    expect(ws.sent.find((message) => message.t === "refused")).toMatchObject({ batch: "b-read", retry: false });
  });
});

/** a whole scene saved through the REST API (PUT /api/scenes/<id>) into the room */
const restSave = (room: Room, kind: "user" | "agent", batchId: string) =>
  saveWhole(
    { rooms: { get: () => room } } as any,
    { scene: { id: "s" } as any, user: fabian as any, role: "write", signedInAt: 0 },
    { scene: parseSceneJson(JSON.stringify({ type: "excalidraw", version: 2, elements: [rect("a", 70, 3)], appState: {}, files: {} })), bytes: 100, batchId, base: undefined, kind },
  );

describe("the room: an agent's whole-scene save (edit_scene of a scene not live in its tab)", () => {
  it("is named after the account, with an origin no tab has", () => {
    expect(restAgentOf(fabian as any)).toEqual({ origin: "api-u-f", agent: { id: "api-u-f:agent", name: "Agent (for Fabian)", color: AGENT_COLOR } });
  });

  it("is stored as an agent's and every tab in the room sees the agent, the account's own too", async () => {
    const { mine, theirs, me, kinds, room } = await twoTabs();
    await restSave(room, "agent", "s-rest-agent");
    await settle();
    expect(kinds).toEqual(["agent"]);
    for (const tab of [theirs, mine]) {
      const applied = tab.sent.find((message) => message.t === "applied");
      expect(applied).toMatchObject({ by: "api-u-f", batch: "s-rest-agent", agent: { id: "api-u-f:agent", name: "Agent (for Fabian)" } });
    }
    const applied = mine.sent.find((message) => message.t === "applied");
    expect(agentPresenceOf(applied, me.id, 0)?.agent.id).toBe("api-u-f:agent");
  });

  it("a person's own save carries no agent", async () => {
    const { theirs, kinds, room } = await twoTabs();
    await restSave(room, "user", "s-rest-user");
    await settle();
    expect(kinds).toEqual(["user"]);
    const applied = theirs.sent.find((message) => message.t === "applied");
    expect(applied).toMatchObject({ by: null, batch: "s-rest-user" });
    expect(applied).not.toHaveProperty("agent");
  });
});

const AGENT = { id: "c1:agent", name: "Agent (for Fabian)", color: AGENT_COLOR };

describe("the others' tab: the agent's presence", () => {
  it("puts the cursor in the middle of what it changed and highlights it", () => {
    const presence = agentPresenceOf(
      { agent: AGENT, by: "c1", elements: [{ id: "a", x: 0, y: 0, width: 100, height: 50 }, { id: "b", x: 200, y: 100, width: 100, height: 50 }, { id: "gone", x: 900, y: 900, isDeleted: true }] },
      "c2",
      1_000,
    );
    expect(presence).toEqual({ agent: AGENT, from: "c1", pointer: { x: 150, y: 75 }, selection: ["a", "b"], highlightUntil: 1_000 + AGENT_HIGHLIGHT_MS, until: 1_000 + AGENT_PRESENCE_MS });
  });

  it("points at deleted elements when that is all it changed", () => {
    const presence = agentPresenceOf({ agent: AGENT, by: "c1", elements: [{ id: "gone", x: 10, y: 20, width: 0, height: 0, isDeleted: true }] }, "c2", 0);
    expect(presence?.pointer).toEqual({ x: 10, y: 20 });
    expect(presence?.selection).toEqual([]);
  });

  it("is nothing for this tab's own agent, a change without an agent, or a malformed one", () => {
    expect(agentPresenceOf({ agent: AGENT, by: "c1", elements: [] }, "c1", 0)).toBeNull();
    expect(agentPresenceOf({ by: "c1", elements: [] }, "c2", 0)).toBeNull();
    expect(agentPresenceOf({ agent: { ...AGENT, name: "" }, by: "c1" }, "c2", 0)).toBeNull();
    expect(agentPresenceOf({ agent: { ...AGENT, name: "x".repeat(81) }, by: "c1" }, "c2", 0)).toBeNull();
    expect(agentPresenceOf({ agent: AGENT, by: null }, "c2", 0)).toBeNull();
    expect(agentPresenceOf({ agent: "Agent", by: "c1" }, "c2", 0)).toBeNull();
  });

  it("finds the middle of boxes (negative sizes too), or none", () => {
    expect(middleOf([{ x: 10, y: 10, width: -10, height: -10 }])).toEqual({ x: 5, y: 5 });
    expect(middleOf([{ x: "a", y: 1 }])).toBeNull();
    expect(middleOf([])).toBeNull();
  });

  it("goes half a minute after its last change, or when its tab leaves", () => {
    const state = (from: string, until: number): AgentState => ({ agent: { ...AGENT, id: `${from}:agent` }, from, pointer: null, selection: [], highlightUntil: 0, until });
    const agents = new Map([
      ["c1:agent", state("c1", 5_000)],
      ["c3:agent", state("c3", 9_000)],
    ]);
    expect(expiredAgents(agents, 4_999)).toEqual([]);
    expect(expiredAgents(agents, 5_000)).toEqual(["c1:agent"]);
    expect(expiredAgents(agents, 0, "c3")).toEqual(["c3:agent"]);
  });

  it("shows as a collaborator of its own: name, colour, cursor, highlight", () => {
    const presence = agentPresenceOf({ agent: AGENT, by: "c1", elements: [{ id: "a", x: 0, y: 0, width: 10, height: 10 }] }, "c2", 0)!;
    const collaborators = collaboratorsOf(null, [], "active", [presence]);
    expect(collaborators.get("c1:agent")).toEqual({
      id: "c1:agent",
      socketId: "c1:agent",
      username: "Agent (for Fabian)",
      avatarUrl: agentAvatarUrl(AGENT_COLOR),
      color: { background: AGENT_COLOR, stroke: AGENT_COLOR },
      userState: "active",
      selectedElementIds: { a: true },
      pointer: { x: 5, y: 5, tool: "pointer" },
      button: "up",
    });
    expect(collaboratorsOf(null, [], "active", [{ ...presence, pointer: null }]).get("c1:agent")).not.toHaveProperty("pointer");
    expect(collaboratorsOf(null, [], "active").size).toBe(0);
  });
});
