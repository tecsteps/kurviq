// Who is who in a cloud scene's room (2026-12-15: two identical avatars of one
// person, one of them the tab an agent worked through):
//  - a tab an agent works through says so in its "state" (`agent`, a boolean;
//    online/server/src/live.ts presenceOf), the others mark that person
//    "<name> · agent working here" with a robot badge (src/online/livePresence.ts);
//  - the others' accounts (the domain of their email) go only to those who see
//    members' emails anyway (online/server/src/room/room.ts seesAccounts);
//  - the agent's own collaborator stays half a minute and has a robot picture;
//  - a cloud scene's link this account may not open: the no-access dialog
//    (src/online/cloudShareRules.ts cloudLinkTarget).
import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { attachSocket, presenceOf } from "../../online/server/src/live";
import { Room, TICK_MS, accountOf, personFor, seesAccounts } from "../../online/server/src/room/room";
import { AGENT_WORKING_MS, agentActivity, agentWorking } from "../src/online/agentActivity";
import { cloudLinkTarget, noAccessTitle } from "../src/online/cloudShareRules";
import {
  AGENT_COLOR,
  AGENT_HIGHLIGHT_MS,
  AGENT_PRESENCE_MS,
  agentAvatarUrl,
  agentPresenceOf,
  agentWorkingAvatarUrl,
  collaboratorsOf,
  fadeHighlights,
  personLabel,
  stateMessage,
} from "../src/online/livePresence";

import type { Conn, RoomStore } from "../../online/server/src/room/room";
import type { Role } from "../../online/server/src/store";
import type { El, SceneState } from "../../online/server/src/room/core";
import type { PersonState, RoomPerson } from "../src/online/livePresence";

const rect = (id: string): El => ({ id, type: "rectangle", x: 0, y: 0, width: 10, height: 10, version: 1, versionNonce: 1, index: `a${id}`, strokeColor: "#000" });

/** a room's storage in memory; `entries`: each account's role through its own entry (missing: through the link only) */
const memoryStore = (entries: Record<string, Role | null> = {}): RoomStore => {
  const state: SceneState = { seq: 1, elements: new Map([["a", rect("a")]]), doc: {} };
  return {
    load: async () => ({ seq: state.seq, elements: new Map(state.elements), doc: state.doc }),
    commit: async () => ++state.seq,
    seqOfBatch: async () => null,
    landed: async () => new Set<string>(),
    changedSince: async () => [],
    access: async (userId) => ({ role: entries[userId] ?? "write", entry: entries[userId] ?? null, trashed: false }),
  };
};

/** a tab that keeps what it was sent */
const tab = (id: string, email: string) => {
  const sent: any[] = [];
  const c: Conn = {
    id,
    person: { id, userId: `u-${id}`, name: "Fabian Wesner", avatar: "https://lh3.example/photo", color: "#1971c2", role: "write" },
    email,
    send: (message) => sent.push(message),
    close: () => {},
    isOpen: () => true,
  };
  return { c, sent, of: (t: string) => sent.filter((m) => m.t === t) };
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

describe("the server: an agent working through a tab", () => {
  it("takes `agent` of a state only as a boolean, next to the idle state", () => {
    expect(presenceOf({ t: "state", s: "idle", agent: true })).toEqual([
      { kind: "state", value: "idle" },
      { kind: "agent", value: true },
    ]);
    expect(presenceOf({ t: "state", s: "active", agent: false })).toEqual([
      { kind: "state", value: "active" },
      { kind: "agent", value: false },
    ]);
    for (const agent of ["yes", 1, null, { name: "x" }, ["a"]]) {
      expect(presenceOf({ t: "state", s: "active", agent })).toEqual([{ kind: "state", value: "active" }]);
    }
    expect(presenceOf({ t: "state", s: "<b>" })).toEqual([{ kind: "state", value: "active" }]);
    expect(presenceOf({ t: "nothing", agent: true })).toEqual([]);
    expect(presenceOf(null)).toEqual([]);
  });

  describe("in the room", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("goes to the others with the tab's state (a reader's tab too)", async () => {
      const room = new Room("s", memoryStore({ "u-b": "read" }));
      const [a, b] = [tab("a", "f@gmail.com"), tab("b", "f@enstoke.com")];
      await room.join(a.c, null);
      await room.join(b.c, null);
      room.presence("b", "state", "active");
      room.presence("b", "agent", true);
      vi.advanceTimersByTime(TICK_MS + 1);
      expect(a.of("presence")).toEqual([{ t: "presence", updates: [{ from: "b", state: "active", agent: true }] }]);
      expect(b.of("presence")).toEqual([]);
    });
  });

  it("over the socket: the tab's state message carries it, nothing else rides along", async () => {
    const room = new Room("s", memoryStore());
    const [mine, theirs] = [new FakeSocket(), new FakeSocket()];
    attachSocket(() => room, mine as any, { id: "u-f", email: "f@enstoke.com", name: "Fabian Wesner", avatar: null } as any, "write", 1_000);
    attachSocket(() => room, theirs as any, { id: "u-g", email: "f@gmail.com", name: "Fabian Wesner", avatar: null } as any, "write", 1_000);
    mine.say({ t: "hello", v: 1 });
    theirs.say({ t: "hello", v: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    mine.say({ t: "state", s: "active", agent: true, extra: "<script>" });
    await new Promise((resolve) => setTimeout(resolve, TICK_MS + 30));
    const updates = theirs.sent.filter((m) => m.t === "presence").flatMap((m) => m.updates);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ state: "active", agent: true });
    expect(updates[0]).not.toHaveProperty("extra");
  });
});

describe("the server: whose accounts a tab sees", () => {
  it("the owner and people added with Can edit (who see members' emails in the share dialog); nobody through the link or with view / comment", () => {
    expect(seesAccounts("owner")).toBe(true);
    expect(seesAccounts("write")).toBe(true);
    expect(seesAccounts("comment")).toBe(false);
    expect(seesAccounts("read")).toBe(false);
    expect(seesAccounts(null)).toBe(false);
    expect(seesAccounts(undefined)).toBe(false);
  });

  it("an account is the domain of the email, nothing else", () => {
    expect(accountOf("Fabian@Enstoke.com")).toBe("enstoke.com");
    expect(accountOf("a@b@gmail.com")).toBe("gmail.com");
    expect(accountOf("no-at-sign")).toBeNull();
    expect(accountOf("@gmail.com")).toBeNull();
    expect(accountOf("x@<script>")).toBeNull();
    expect(accountOf(null)).toBeNull();
    const other = tab("b", "fabian@enstoke.com").c;
    expect(personFor({ seesAccounts: true }, other)).toEqual({ ...other.person, account: "enstoke.com" });
    expect(personFor({ seesAccounts: false }, other)).toEqual(other.person);
    expect(personFor({}, other)).not.toHaveProperty("account");
  });

  it("init and join carry accounts only to those who see them", async () => {
    const room = new Room("s", memoryStore({ "u-owner": "owner", "u-link": null, "u-viewer": "read" }));
    const owner = tab("owner", "fabian@gmail.com");
    const link = tab("link", "guest@example.org");
    const viewer = tab("viewer", "viewer@example.net");
    const agentTab = tab("agentTab", "fabian@enstoke.com");
    await room.join(owner.c, null);
    await room.join(link.c, null);
    await room.join(viewer.c, null);
    await room.join(agentTab.c, null);
    // the owner: everyone with their account, itself too
    expect(owner.of("init")[0].you.account).toBe("gmail.com");
    expect(owner.of("join").map((m) => [m.person.id, m.person.account])).toEqual([
      ["link", "example.org"],
      ["viewer", "example.net"],
      ["agentTab", "enstoke.com"],
    ]);
    // through the link, or added to view: names only
    for (const t of [link, viewer]) {
      expect(t.of("init")[0].you).not.toHaveProperty("account");
      expect(t.of("init")[0].people.every((p: any) => !("account" in p))).toBe(true);
      expect(t.of("join").every((m) => !("account" in m.person))).toBe(true);
    }
    // the agent's tab joined last (Can edit through the link only, no entry): names only
    expect(agentTab.of("init")[0].people.map((p: any) => p.account ?? null)).toEqual([null, null, null]);
  });

  it("a change of the entry sends the others again, with or without accounts", async () => {
    const entries: Record<string, Role | null> = { "u-a": "owner", "u-b": null };
    const room = new Room("s", memoryStore(entries));
    const [a, b] = [tab("a", "a@gmail.com"), tab("b", "b@enstoke.com")];
    await room.join(a.c, null);
    await room.join(b.c, null);
    expect(b.of("init")[0].people[0]).not.toHaveProperty("account");
    room.setRole("u-b", "write", "write"); // added with Can edit
    expect(b.of("join").at(-1).person).toMatchObject({ id: "a", account: "gmail.com" });
    room.setRole("u-b", "write", null); // their entry removed, the link still lets them edit
    expect(b.of("join").at(-1).person).not.toHaveProperty("account");
    const joins = b.of("join").length;
    room.setRole("u-b", "read"); // entry not known: as it was
    expect(b.of("join")).toHaveLength(joins);
  });
});

const person = (over: Partial<RoomPerson> = {}): RoomPerson => ({ id: "c2", userId: "u2", name: "Fabian Wesner", avatar: "https://lh3.example/photo", color: "#1971c2", role: "write", ...over });

const decoded = (url: unknown) => {
  expect(typeof url).toBe("string");
  expect(url as string).toMatch(/^data:image\/svg\+xml,/);
  return decodeURIComponent((url as string).slice("data:image/svg+xml,".length));
};

describe("the tab: how the others are named and drawn", () => {
  it("names a person with their account when the room sent it, and the agent working through their tab", () => {
    expect(personLabel(person())).toBe("Fabian Wesner");
    expect(personLabel(person({ account: "enstoke.com" }))).toBe("Fabian Wesner · enstoke.com");
    expect(personLabel(person({ account: "enstoke.com" }), true)).toBe("Fabian Wesner · enstoke.com · agent working here");
    expect(personLabel(person(), true)).toBe("Fabian Wesner · agent working here");
  });

  it("marks a person an agent works through: label and a picture with the robot badge (their photo otherwise)", () => {
    const others: PersonState[] = [
      { person: person({ id: "c2", account: "enstoke.com" }), agent: true },
      { person: person({ id: "c3", userId: "u3", account: "gmail.com" }) },
    ];
    const map = collaboratorsOf(person({ id: "c1", userId: "u1" }), others, "active");
    expect(map.get("c2")).toMatchObject({ username: "Fabian Wesner · enstoke.com · agent working here" });
    expect(decoded(map.get("c2")?.avatarUrl)).toContain(AGENT_COLOR);
    expect(map.get("c3")).toMatchObject({ username: "Fabian Wesner · gmail.com", avatarUrl: "https://lh3.example/photo" });
    // without accounts (a link-only viewer: the room sent none) the names stay plain
    const plain = collaboratorsOf(null, [{ person: person() }, { person: person({ id: "c4" }), agent: false }], "active");
    expect([...plain.values()].map((c) => c.username)).toEqual(["Fabian Wesner", "Fabian Wesner"]);
    // this tab's own avatar, while its agent works
    const mine = collaboratorsOf(person({ id: "c1" }), [], "active", [], true).get("c1");
    expect(mine?.username).toBe("Fabian Wesner · agent working here");
  });

  it("draws pictures as inline SVG only: no external URL, the name escaped, an unknown colour replaced", () => {
    const robot = decoded(agentAvatarUrl(AGENT_COLOR));
    expect(robot).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    expect(robot).toContain(`fill="${AGENT_COLOR}"`);
    expect(robot).not.toMatch(/href|https?:\/\/(?!www\.w3\.org)/);
    const odd = decoded(agentAvatarUrl('red" onload="x'));
    expect(odd).not.toContain("onload");
    expect(odd).toContain(AGENT_COLOR);
    const marked = decoded(agentWorkingAvatarUrl("<b>", "#2f9e44"));
    expect(marked).toContain("&lt;");
    expect(marked).not.toContain("<b>");
    expect(marked).toContain("#2f9e44");
    expect(decoded(agentWorkingAvatarUrl("émile", "#000"))).toContain(">É<");
    expect(decoded(agentWorkingAvatarUrl("   ", "#000"))).toContain(">?<");
  });

  it("the agent stays half a minute after its change, its highlight a few seconds", () => {
    const agent = agentPresenceOf({ agent: { id: "c2:agent", name: "Agent (for Fabian)", color: AGENT_COLOR }, by: "c2", elements: [{ id: "a", x: 0, y: 0, width: 10, height: 10 }] }, "c1", 0)!;
    expect(AGENT_PRESENCE_MS).toBe(30_000);
    expect(agent.until).toBe(30_000);
    expect(fadeHighlights([agent], AGENT_HIGHLIGHT_MS - 1)).toBe(false);
    expect(agent.selection).toEqual(["a"]);
    expect(fadeHighlights([agent], AGENT_HIGHLIGHT_MS)).toBe(true);
    expect(agent.selection).toEqual([]);
    expect(fadeHighlights([agent], AGENT_HIGHLIGHT_MS + 1)).toBe(false);
    const shown = collaboratorsOf(null, [], "active", [agent]).get("c2:agent");
    expect(shown?.selectedElementIds).toEqual({});
    expect(shown?.pointer).toEqual({ x: 5, y: 5, tool: "pointer" });
  });
});

describe("the tab: whether an agent works through it", () => {
  it("counts two minutes after the agent's last command (not the health check)", () => {
    expect(agentWorking(0, 1_000)).toBe(false);
    expect(agentWorking(1_000, 1_000 + AGENT_WORKING_MS - 1)).toBe(true);
    expect(agentWorking(1_000, 1_000 + AGENT_WORKING_MS)).toBe(false);
    agentActivity.note("status", 5_000);
    expect(agentActivity.working(5_000)).toBe(false);
    let told = 0;
    const stop = agentActivity.subscribe(() => told++);
    agentActivity.note("edit", 5_000);
    stop();
    expect(told).toBe(1);
    expect(agentActivity.working(5_000 + AGENT_WORKING_MS - 1)).toBe(true);
    expect(agentActivity.working(5_000 + AGENT_WORKING_MS)).toBe(false);
  });

  it("says it in its state message, sent again only when that changes", () => {
    expect(stateMessage("active", true)).toEqual({ message: { t: "state", s: "active", agent: true }, key: "active:agent" });
    expect(stateMessage("idle", false)).toEqual({ message: { t: "state", s: "idle", agent: false }, key: "idle" });
    expect(stateMessage("active", true).key).not.toBe(stateMessage("active", false).key);
  });
});

describe("a cloud scene's link: where it leads", () => {
  const listed = [
    { id: "own-id", name: "Mine", shared: false },
    { id: "shared-id", name: "Theirs", shared: true },
  ];
  const never = async (): Promise<number> => {
    throw new Error("not asked");
  };

  it("own scenes among the own, scenes shared by email in their space, without asking more", async () => {
    expect(await cloudLinkTarget("own-id", listed, never)).toEqual({ kind: "own", name: "Mine" });
    expect(await cloudLinkTarget("shared-id", listed, never)).toEqual({ kind: "space" });
  });

  it("a scene not listed: its space when the server lets this account read it (the link), the no-access dialog on 404", async () => {
    expect(await cloudLinkTarget("x", listed, async () => 200)).toEqual({ kind: "space" });
    expect(await cloudLinkTarget("x", listed, async () => 404)).toEqual({ kind: "noAccess" });
  });

  it("the server unreachable or another answer: the space, as before (it says read only and why)", async () => {
    expect(await cloudLinkTarget("x", [], async () => 503)).toEqual({ kind: "space" });
    expect(await cloudLinkTarget("x", [], async () => null)).toEqual({ kind: "space" });
    expect(await cloudLinkTarget("x", [], never)).toEqual({ kind: "space" });
  });

  it("names the scene only by the name in the link", () => {
    expect(noAccessTitle("Sani")).toBe("You don't have access to “Sani”");
    expect(noAccessTitle("  ")).toBe("You don't have access to this scene");
  });
});
