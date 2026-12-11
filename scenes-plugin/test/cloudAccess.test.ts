// Phase 4 (sharing and comments): the permission matrix of the one access
// module (online/server/src/access.ts), every actor × every action, from the
// table online/server/test/permissionMatrix.json (the HTTP / WebSocket run of
// the same table: online/server/test/permissions.mjs). Plus the sharing
// helpers of the server and the app: invites, comment reads and unread
// threads, the share dialog's URL, "Shared with me", agents on shared scenes.
import { describe, expect, it } from "vitest";

import { authorKey } from "../../scenes-mcp/sceneComments.mjs";
import { EventEmitter } from "node:events";

import { ACTION_NAMES, ACTIONS, addAction, allowed, effectiveRole, entryRole, messageAction, refusalOf } from "../../online/server/src/access";
import { attachSocket, updateAction } from "../../online/server/src/live";
import { AccountLimits, LIMITS } from "../../online/server/src/rateLimit";
import { cleanEmail, memberView, readsOf, unreadThreads } from "../../online/server/src/sharing";
import { emailVerified, refreshedUser } from "../../online/worker/auth";
import { linkReadable, publicKey } from "../../online/server/src/publicSnapshot";
import { fileKeyAllowed } from "../../online/worker/blobs";
import { Room } from "../../online/server/src/room/room";
import { cloudSceneSpace, isCloudSceneId, isCloudSpace, ownSpaceTarget, pickSpace, sharedCloudIdOf } from "../src/spaces";
import { cloudSceneLink, isShareSuffix, memberNote, sharedCloudEntries, sharingRights, splitShare } from "../src/online/cloudShareRules";
import { cloudPublicVersion, readCloudPublic } from "../src/online/cloudPublic";
import { cloudReadsOf, readsAnswer } from "../src/comments/cloudReads";
import { isUnread, mergeSeen, withSince } from "../src/comments/listRules";
import { agentEditRefusal, guardedViewMode } from "../src/online/liveRole";
import { cloudHomeOf, NO_ACCESS_TEXT, READ_ONLY_TEXT } from "../src/homes/cloud";
import matrixFile from "../../online/server/test/permissionMatrix.json";

import type { Action, Actor, LinkAccess, Role, RoleFacts } from "../../online/server/src/access";
import type { Conn, RoomStore } from "../../online/server/src/room/room";
import type { El, SceneState } from "../../online/server/src/room/core";
import type { SceneRow } from "../../online/server/src/store";

const OWNER = "u-owner";
const ME = "u-me";

/** each actor of the matrix: the scene's settings and who asks (expired: the Worker's signature is refused first) */
const FACTS: Record<string, (RoleFacts & { expired?: boolean }) | "expired"> = {
  owner: { ownerId: OWNER, linkAccess: "none", membersEnabled: true, trashed: false, userId: OWNER, memberRole: null },
  write: { ownerId: OWNER, linkAccess: "none", membersEnabled: true, trashed: false, userId: ME, memberRole: "write" },
  comment: { ownerId: OWNER, linkAccess: "none", membersEnabled: true, trashed: false, userId: ME, memberRole: "comment" },
  read: { ownerId: OWNER, linkAccess: "none", membersEnabled: true, trashed: false, userId: ME, memberRole: "read" },
  "link-write": { ownerId: OWNER, linkAccess: "write", membersEnabled: true, trashed: false, userId: ME, memberRole: null },
  "link-comment": { ownerId: OWNER, linkAccess: "comment", membersEnabled: true, trashed: false, userId: ME, memberRole: null },
  "link-read": { ownerId: OWNER, linkAccess: "read", membersEnabled: true, trashed: false, userId: ME, memberRole: null },
  "guest-link": { ownerId: OWNER, linkAccess: "read", membersEnabled: true, trashed: false, userId: null, memberRole: null },
  guest: { ownerId: OWNER, linkAccess: "none", membersEnabled: true, trashed: false, userId: null, memberRole: null },
  outsider: { ownerId: OWNER, linkAccess: "none", membersEnabled: true, trashed: false, userId: ME, memberRole: null },
  // removed: the entry is gone (the database has no row any more)
  removed: { ownerId: OWNER, linkAccess: "none", membersEnabled: true, trashed: false, userId: ME, memberRole: null },
  // the owner switched the people added off: the entry is still there
  "members-off": { ownerId: OWNER, linkAccess: "none", membersEnabled: false, trashed: false, userId: ME, memberRole: "write" },
  expired: "expired",
  // added as Can view, the link gives Can edit: adding people needs Can edit by their own entry
  "read-link-write": { ownerId: OWNER, linkAccess: "write", membersEnabled: true, trashed: false, userId: ME, memberRole: "read" },
};

const actorOf = (name: string): Actor | null => {
  const facts = FACTS[name];
  if (facts === "expired") {
    return null;
  }
  return { role: effectiveRole(facts), signedIn: facts.userId !== null, link: facts.linkAccess, entry: entryRole(facts) };
};

const { actors, matrix } = matrixFile as { actors: string[]; matrix: Record<string, string> };

describe("the permission matrix", () => {
  it("has a row for every action and a cell for every actor (a missing cell fails)", () => {
    expect(Object.keys(matrix).sort((a, b) => a.localeCompare(b))).toEqual([...ACTION_NAMES].sort((a, b) => a.localeCompare(b)));
    expect([...actors].sort((a, b) => a.localeCompare(b))).toEqual(Object.keys(FACTS).sort((a, b) => a.localeCompare(b)));
    for (const row of Object.values(matrix)) {
      expect(row).toMatch(new RegExp(`^[Y-]{${actors.length}}$`));
    }
  });

  const ordered = (matrixFile as { actors: string[] }).actors;
  for (const action of ACTION_NAMES) {
    it(`${action}: ${ACTIONS[action].what}`, () => {
      const got = ordered.map((name) => {
        const actor = actorOf(name);
        return actor && allowed(actor, action) ? "Y" : "-";
      });
      expect(got.join("")).toBe(matrix[action]);
    });
  }
});

describe("roles", () => {
  const base: RoleFacts = { ownerId: OWNER, linkAccess: "none", membersEnabled: true, trashed: false, userId: ME, memberRole: null };
  it("takes the higher of the entry and the link; signed out the link gives read at most", () => {
    expect(effectiveRole({ ...base, memberRole: "read", linkAccess: "comment" })).toBe("comment");
    expect(effectiveRole({ ...base, memberRole: "write", linkAccess: "read" })).toBe("write");
    expect(effectiveRole({ ...base, userId: null, linkAccess: "write" })).toBe("read");
  });
  it("gives a trashed scene to its owner only", () => {
    expect(effectiveRole({ ...base, trashed: true, memberRole: "write" })).toBeNull();
    expect(effectiveRole({ ...base, trashed: true, userId: OWNER })).toBe("owner");
  });
  it("keeps the link when the people added are switched off", () => {
    expect(effectiveRole({ ...base, membersEnabled: false, memberRole: "write", linkAccess: "read" })).toBe("read");
  });
  it("lets Write add only Read-only and Comment", () => {
    expect(addAction("read")).toBe("members.addLimited");
    expect(addAction("comment")).toBe("members.addLimited");
    expect(addAction("write")).toBe("members.addWrite");
  });
  it("names the room's message kinds and what an update is", () => {
    expect(messageAction("preview")).toBe("msg.preview");
    expect(messageAction("hello")).toBeNull();
    expect(updateAction({ id: "b", doc: { kurviqComments: [] } })).toBe("msg.comment");
    expect(updateAction({ id: "b", elements: [{ el: {} }] })).toBe("msg.update");
    expect(updateAction({ id: "b", doc: { appState: {} } })).toBe("msg.update");
  });
  it("refuses with 404 (no access), 403 (owner only) or read-only", () => {
    expect(refusalOf(null, "scene.read").status).toBe(404);
    expect(refusalOf("write", "members.remove")).toMatchObject({ status: 403, message: "Only the scene's owner can do this" });
    expect(refusalOf("read", "scene.save")).toMatchObject({ status: 403, readOnly: true, message: "You have read-only access to this scene" });
  });
});

describe("the room per message kind", () => {
  const store = (): RoomStore => ({ load: async () => ({ seq: 0, elements: new Map(), doc: {} }), commit: async () => 1, seqOfBatch: async () => null, changedSince: async () => [] });
  const conn = (id: string, role: Role) => {
    const sent: any[] = [];
    const c: Conn = { id, person: { id, userId: `u-${id}`, name: id, avatar: null, color: "#000", role }, email: `${id}@example.com`, send: (m) => sent.push(m), close: () => {}, isOpen: () => true };
    return { c, sent };
  };
  it("passes cursors of readers on, previews only of writers", async () => {
    const room = new Room("s", store());
    const reader = conn("r", "read");
    const writer = conn("w", "write");
    const watcher = conn("o", "owner");
    for (const one of [reader, writer, watcher]) {
      await room.join(one.c, null);
    }
    room.presence("r", "pointer", { x: 1, y: 2 });
    room.presence("r", "preview", [{ id: "x", type: "rectangle", version: 1, versionNonce: 1 }]);
    room.presence("w", "preview", [{ id: "y", type: "rectangle", version: 1, versionNonce: 1 }]);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const updates = watcher.sent.filter((m) => m.t === "presence").flatMap((m) => m.updates);
    expect(updates.find((u) => u.from === "r")).toMatchObject({ pointer: { x: 1, y: 2 } });
    expect(updates.find((u) => u.from === "r")?.preview).toBeUndefined();
    expect(updates.find((u) => u.from === "w")?.preview).toHaveLength(1);
  });
  it("tells a member whose role changed, and closes the sockets of someone removed", async () => {
    const room = new Room("s", store());
    const member = conn("m", "write");
    const closed: number[] = [];
    member.c.close = (code) => closed.push(code);
    await room.join(member.c, null);
    room.setRole("u-m", "comment");
    expect(member.sent.at(-1)).toEqual({ t: "access", role: "comment" });
    room.setRole("u-m", null);
    expect(closed).toEqual([4403]);
    expect(room.conns.size).toBe(0);
  });
});

describe("sharing on the server", () => {
  it("keeps addresses lowercased and refuses what isn't one", () => {
    expect(cleanEmail("  Anna@Example.COM ")).toBe("anna@example.com");
    expect(cleanEmail("not an address")).toBeNull();
    expect(cleanEmail("a@b")).toBeNull();
    expect(cleanEmail(42)).toBeNull();
  });
  it("takes only valid thread ids and times as read", () => {
    expect(readsOf({ "thread-1": 5, "bad id!": 3, shortx: -1, another: "x", "thread-2": 7.9 })).toEqual([
      ["thread-1", 5],
      ["thread-2", 7],
    ]);
    expect(readsOf(null)).toEqual([]);
  });
  it("counts threads with others' comments newer than what was seen", async () => {
    const mine = await authorKey("me@example.com");
    const theirs = await authorKey("anna@example.com");
    const comment = (id: string, key: string, at: number, thread = id) => ({ id, thread, by: { key, name: "x" }, at, u: at, text: "hi", ...(thread === id ? { pin: { x: 0, y: 0 } } : {}) });
    const comments = [
      comment("thread-aaa", theirs, 100),
      comment("thread-bbb", mine, 100),
      comment("reply-bbb1", theirs, 300, "thread-bbb"),
      comment("thread-ccc", theirs, 50),
    ];
    expect(unreadThreads(comments, mine, new Map(), 60)).toBe(2); // aaa, bbb (ccc: before access)
    expect(unreadThreads(comments, mine, new Map([["thread-bbb", 300]]), 60)).toBe(1);
    expect(unreadThreads(comments, theirs, new Map(), 0)).toBe(1); // for Anna: only bbb's start is someone else's
  });
  it("keeps a public snapshot only while the link may read", () => {
    const scene = { trashed_at: null, link_access: "read" } as unknown as SceneRow;
    expect(linkReadable(scene)).toBe(true);
    expect(linkReadable({ ...scene, link_access: "none" as LinkAccess })).toBe(false);
    expect(linkReadable({ ...scene, trashed_at: new Date() })).toBe(false);
    expect(linkReadable(null)).toBe(false);
    expect(publicKey("abc")).toBe("pub/abc.json");
  });
  it("lets the server keep it in R2 under pub/<sceneId>.json, nothing else under pub/", () => {
    const id = "0f8e2a6c-1b2d-4c3e-8f9a-0b1c2d3e4f5a";
    expect(fileKeyAllowed(publicKey(id))).toBe(true);
    expect(fileKeyAllowed(`pub/${id}.json.bak`)).toBe(false);
    expect(fileKeyAllowed("pub/../f/x.json")).toBe(false);
    expect(fileKeyAllowed(`pub/${id}/other.json`)).toBe(false);
  });
});

describe("shared cloud scenes in the app", () => {
  const id = "0f8e2a6c-1b2d-4c3e-8f9a-0b1c2d3e4f5a";
  it("give a cloud scene someone shared its own space", () => {
    expect(isCloudSceneId(id)).toBe(true);
    expect(isCloudSceneId("1AbCdEfGhIjKlMnOpQrStUvWxYz012345")).toBe(false);
    expect(cloudSceneSpace(id)).toBe(`k:${id}`);
    expect(pickSpace(`k:${id}`, "c:me@example.com")).toBe(`k:${id}`);
    expect(pickSpace("k:nope", "c:me@example.com")).toBe("c:me@example.com");
    expect(sharedCloudIdOf(`k:${id}`)).toBe(id);
    expect(isCloudSpace(`k:${id}`)).toBe(true);
    // a shared scene's space never moves to the account's own
    expect(ownSpaceTarget(`k:${id}`, "me@example.com", null, true)).toBeNull();
  });
  it("puts the share dialog at /<name>/share in cloud spaces, and at /s/<id>/<name>/share anywhere", () => {
    expect(splitShare("/Plan/share", true)).toEqual({ path: "/Plan", share: true });
    expect(splitShare("/Plan/share", false)).toEqual({ path: "/Plan/share", share: false });
    expect(splitShare(`/s/${id}/Plan/share`, false)).toEqual({ path: `/s/${id}/Plan`, share: true });
    expect(isShareSuffix("/share", true)).toBe(false);
    expect(splitShare("/Plan", true)).toEqual({ path: "/Plan", share: false });
  });
  it("offers in the dialog what the role may do", () => {
    expect(sharingRights("owner")).toEqual({ add: true, manage: true, roles: ["read", "comment", "write"] });
    expect(sharingRights("write")).toEqual({ add: true, manage: false, roles: ["read", "comment"] });
    expect(sharingRights("comment").add).toBe(false);
    expect(cloudSceneLink("https://kurviq.com", id, "Q4 plan", { present: true })).toBe(`https://kurviq.com/s/${id}/Q4%20plan?present`);
  });
  it("lists the scenes shared with me with their unread threads", () => {
    const entries = sharedCloudEntries([{ id, name: "Plan", role: "write", owner: { email: "anna@example.com", name: "Anna" } }], { [id]: 2 });
    expect(entries).toEqual([{ fileId: id, name: "Plan", owner: "Anna · 2 unread", canEdit: true, unread: 2 }]);
  });
  it("refuses agents' edits by the tab's role", () => {
    expect(agentEditRefusal("read", { comments: [] })).toContain("read-only access");
    expect(agentEditRefusal("comment", { add: [{}] })).toContain("only comment");
    expect(agentEditRefusal("comment", { comments: [{ op: "add" } as any] })).toBeNull();
    expect(agentEditRefusal("write", { add: [{}] })).toBeNull();
    expect(agentEditRefusal(null, { add: [{}] })).toBeNull();
  });
});

describe("comment reads across devices", () => {
  it("merges the newer time per thread", () => {
    const seen = { since: 10, threads: { a: 5 } };
    expect(mergeSeen(seen, { a: 3 })).toBe(seen);
    expect(mergeSeen(seen, { a: 9, b: 2 })).toEqual({ since: 10, threads: { a: 9, b: 2 } });
  });
  it("sends and reads them only for cloud scenes", async () => {
    const sent: Array<[string, Record<string, number>]> = [];
    const deps = { cloud: true, idOf: async (name: string) => (name === "Plan" ? "id-1" : null), reads: async () => ({ threads: { t: 4 }, since: 100 }), markRead: async (sceneId: string, threads: Record<string, number>) => sent.push([sceneId, threads]) };
    const reads = cloudReadsOf(deps);
    expect(await reads.pull("Plan")).toEqual({ threads: { t: 4 }, since: 100 });
    expect(await reads.pull("Other")).toEqual({ threads: {}, since: null });
    await reads.push("Plan", "t", 7);
    expect(sent).toEqual([["id-1", { t: 7 }]]);
    const local = cloudReadsOf({ ...deps, cloud: false });
    expect(await local.pull("Plan")).toEqual({ threads: {}, since: null });
  });
  it("a thread never opened is unread since the account got the scene, on every device (QA: read on a new device)", () => {
    const thread = { id: "t1", root: { id: "t1", thread: "t1", by: { name: "B", key: "kb" }, text: "hi", at: 2_000, u: 2_000 }, replies: [], resolved: false, last: 2_000 } as any;
    const me = { key: "ka", name: "A", email: null };
    const newDevice = { since: 5_000, threads: {} }; // this browser keeps track from after the thread was written
    expect(isUnread(thread, me, newDevice)).toBe(false);
    expect(isUnread(thread, me, withSince(newDevice, 1_000))).toBe(true); // the server's since: the account got the scene at 1000
    expect(isUnread(thread, me, withSince({ since: 5_000, threads: { t1: 2_000 } }, 1_000))).toBe(false); // opened on another device
    expect(withSince(newDevice, null)).toBe(newDevice); // not a cloud scene: this browser's own start
  });
  it("the reads API answers the threads and since when", () => {
    expect(readsAnswer({ threads: { t: 4 }, since: 1_234 })).toEqual({ threads: { t: 4 }, since: 1_234 });
    expect(readsAnswer({ threads: {} })).toEqual({ threads: {}, since: null }); // an older server
    expect(readsAnswer({ since: "x" })).toEqual({ threads: {}, since: null });
  });
});

describe("the public snapshot in the viewer", () => {
  const id = "0f8e2a6c-1b2d-4c3e-8f9a-0b1c2d3e4f5a";
  it("reads it with its name and version, asks to sign in when there is none", async () => {
    const asked: Array<{ url: string; credentials: unknown }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      asked.push({ url, credentials: init.credentials });
      return url.includes(id)
        ? new Response('{"elements":[]}', { status: 200, headers: { "X-Kurviq-Version": "7", "X-Kurviq-Name": encodeURIComponent("Q4 plan") } })
        : new Response("{}", { status: 404 });
    }) as unknown as typeof fetch;
    expect(await readCloudPublic(id, fetchImpl)).toMatchObject({ scene: { name: "Q4 plan", version: "7", canEdit: false, public: true } });
    expect(await readCloudPublic("other", fetchImpl)).toEqual({ signIn: true });
    expect(await cloudPublicVersion(id, fetchImpl)).toBe("7");
    expect(asked[0]).toEqual({ url: `/api/scenes/${id}/public`, credentials: "omit" });
  });
});

describe("the cloud home of a shared scene's space", () => {
  const id = "0f8e2a6c-1b2d-4c3e-8f9a-0b1c2d3e4f5a";
  const listed = (role: string, shared = true) => ({ id, name: "Plan", version: "4", updatedAt: "2026-12-10T00:00:00Z", role, linkAccess: "none", shared, owner: { email: "anna@example.com", name: "Anna" } });
  const server = (scenes: unknown[], members: unknown = null) =>
    (async (input: string) => {
      if (input === "/api/scenes") {
        return new Response(JSON.stringify({ scenes }), { status: 200 });
      }
      if (input === `/api/scenes/${id}/members` && members) {
        return new Response(JSON.stringify(members), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "Scene not found" }), { status: 404 });
    }) as unknown as typeof fetch;

  it("holds just that scene, read only for a reader, and makes none", async () => {
    const home = cloudHomeOf(server([listed("read"), { ...listed("owner", false), id: "other", name: "Mine" }]), () => null, () => id);
    const listing = await home.list();
    expect(listing.scenes.map((scene) => scene.name)).toEqual(["Plan"]);
    expect(listing.status.readOnly).toBe(READ_ONLY_TEXT);
    expect(home.sharedScenes()).toHaveLength(1);
    await expect(home.save("New", "{}", "none")).rejects.toMatchObject({ status: 403 });
  });
  it("finds a scene opened through its link, and says so when access is gone", async () => {
    const linked = cloudHomeOf(server([], { id, name: "Plan", version: "4", updatedAt: "2026-12-10T00:00:00Z", role: "comment", linkAccess: "comment", owner: { email: "a@example.com", name: null } }), () => null, () => id);
    const listing = await linked.list();
    expect(listing.scenes.map((scene) => scene.version)).toEqual(["4"]);
    expect(listing.status.readOnly).toBeNull();
    const gone = cloudHomeOf(server([]), () => null, () => id);
    // read only from now on (QA: a removed person kept an editable scene)
    await expect(gone.list()).rejects.toMatchObject({ status: 403, message: NO_ACCESS_TEXT, readOnly: true });
  });
  it("leaves shared scenes out of the own space's list", async () => {
    const home = cloudHomeOf(server([listed("write"), { ...listed("owner", false), id: "other", name: "Mine" }]));
    expect((await home.list()).scenes.map((scene) => scene.name)).toEqual(["Mine"]);
    expect(home.sharedScenes().map((scene) => scene.name)).toEqual(["Plan"]);
  });
});

/** every action is in the module's own list (no unnamed one) */
const _typed: Action[] = ACTION_NAMES;
void _typed;

// -----------------------------------------------------------------------------
// security review of phase 4: removal, trash and link access always win
// -----------------------------------------------------------------------------

const rect = (id: string, x = 0, version = 1): El => ({ id, type: "rectangle", x, y: 0, width: 10, height: 10, version, versionNonce: version, index: `a${id}`, strokeColor: "#000" });

/** a scene in memory whose access the test changes (as the database would) */
const accessStore = (initial: Record<string, Role | null>, elements: El[] = [rect("a")]) => {
  const state: SceneState = { seq: 1, elements: new Map(elements.map((e) => [e.id, e])), doc: { appState: { viewBackgroundColor: "#fff" } } };
  const roles = new Map(Object.entries(initial));
  const facts = { trashed: false, reads: 0 };
  let onAccess: (() => void) | null = null;
  const commits: string[] = [];
  const store: RoomStore = {
    load: async () => ({ seq: state.seq, elements: new Map(state.elements), doc: state.doc }),
    commit: async ({ batchId }) => {
      commits.push(batchId);
      state.seq += 1;
      return state.seq;
    },
    seqOfBatch: async () => null,
    changedSince: async () => [],
    access: async (userId) => {
      facts.reads++;
      const answer = { role: userId ? (roles.get(userId) ?? null) : null, trashed: facts.trashed };
      const hook = onAccess;
      onAccess = null;
      hook?.(); // something changes while the access is read
      return answer;
    },
  };
  return { store, roles, facts, commits, whileReading: (fn: () => void) => (onAccess = fn) };
};

const tab = (id: string, role: Role) => {
  const sent: any[] = [];
  const closed: number[] = [];
  let open = true;
  const c: Conn = {
    id,
    person: { id, userId: `u-${id}`, name: id, avatar: null, color: "#000", role },
    email: `${id}@example.com`,
    send: (m) => sent.push(m),
    close: (code) => {
      closed.push(code);
      open = false;
    },
    isOpen: () => open,
  };
  return { c, sent, closed };
};

describe("the room reads access again (security review)", () => {
  it("a socket opened before its removal can't join: the room asks the database at the hello", async () => {
    const { store, roles } = accessStore({ "u-m": "write" });
    const room = new Room("s", store);
    roles.set("u-m", null); // removed after the socket opened, before its hello
    const m = tab("m", "write");
    await room.join(m.c, null);
    expect(m.closed).toEqual([4403]);
    expect(room.conns.size).toBe(0);
    expect(m.sent.some((x) => x.t === "init")).toBe(false);
  });
  it("joins with the role it has now, not the one it opened with", async () => {
    const { store, roles } = accessStore({ "u-m": "write" });
    const room = new Room("s", store);
    roles.set("u-m", "comment");
    const m = tab("m", "write");
    await room.join(m.c, null);
    expect(m.c.person.role).toBe("comment");
    expect(m.sent.find((x) => x.t === "init")?.you.role).toBe("comment");
  });
  it("a removal while the join reads the access is read again before the tab is in", async () => {
    const { store, roles, whileReading } = accessStore({ "u-m": "write" });
    const room = new Room("s", store);
    const m = tab("m", "write");
    whileReading(() => {
      roles.set("u-m", null);
      room.setRole("u-m", null); // ../api.ts refreshRoles: the joining tab is among the room's users
    });
    expect(room.userIds().has("u-m")).toBe(false);
    await room.join(m.c, null);
    expect(m.closed).toEqual([4403]);
    expect(room.conns.size).toBe(0);
  });
  it("lists joining tabs for refreshRoles", async () => {
    const { store, whileReading } = accessStore({ "u-m": "write" });
    const room = new Room("s", store);
    let seen: string[] = [];
    whileReading(() => (seen = [...room.userIds()]));
    await room.join(tab("m", "write").c, null);
    expect(seen).toEqual(["u-m"]);
  });
  it("a dropped room (trashed, deleted) takes nobody any more", async () => {
    const { store } = accessStore({ "u-m": "write" });
    const room = new Room("s", store);
    room.closeAll(4410, "This scene was moved to the trash");
    const m = tab("m", "write");
    await room.join(m.c, null);
    expect(m.closed).toEqual([4410]);
    expect(room.conns.size).toBe(0);
    expect(room.idle).toBe(true);
  });
  it("a batch queued before a removal lands after it: refused", async () => {
    const { store, roles, commits } = accessStore({ "u-m": "write" });
    const room = new Room("s", store);
    const slow = room.submit({ id: "first", elements: [{ el: rect("a", 5, 2), base: 1, fields: ["x"] }] }, { by: "u-m", role: "write", email: null });
    const queued = room.submit({ id: "queued", elements: [{ el: rect("a", 9, 3), base: 2, fields: ["x"] }] }, { by: "u-m", role: "write", email: null });
    roles.set("u-m", null);
    await slow.catch(() => {});
    await expect(queued).rejects.toThrow("You no longer have access to this scene");
    expect(commits).not.toContain("queued");
  });
  it("a whole save checked with Can edit lands as what the role is now (made Can comment: its element changes are refused)", async () => {
    const { store, roles, commits } = accessStore({ "u-m": "write" });
    const room = new Room("s", store);
    roles.set("u-m", "comment");
    await expect(room.submit({ id: "w", elements: [{ el: rect("a", 50, 2), base: 1, fields: ["x"] }] }, { by: "u-m", role: "write", email: "m@example.com" })).rejects.toThrow();
    expect(commits).toEqual([]);
  });
  it("nothing lands in a trashed scene, not even the owner's", async () => {
    const { store, facts, commits } = accessStore({ "u-o": "owner" });
    const room = new Room("s", store);
    facts.trashed = true;
    await expect(room.submit({ id: "t", elements: [{ el: rect("a", 5, 2), base: 1, fields: ["x"] }] }, { by: "u-o", role: "owner", email: null })).rejects.toThrow("This scene is in the trash");
    expect(commits).toEqual([]);
  });
  it("a commenter can't smuggle element or setting changes: not in a batch, not in a whole save", async () => {
    const { store, commits } = accessStore({ "u-c": "comment" });
    const room = new Room("s", store);
    const who = { by: "u-c", role: "comment" as Role, email: "c@example.com" };
    await expect(room.submit({ id: "s1", doc: { appState: { viewBackgroundColor: "#000" } } }, who)).rejects.toThrow();
    await expect(room.submit({ id: "s2", elements: [{ el: rect("a", 70, 2), base: 1, fields: ["x"] }] }, who)).rejects.toThrow();
    // a whole save of a commenter: only its comments are taken (the element and the background stay)
    const result = await room.submitWhole({ elements: [rect("a", 99, 5)], appState: { viewBackgroundColor: "#000" }, kurviqComments: [] }, "s3", undefined, who);
    expect(result.accepted?.elements ?? []).toEqual([]);
    expect(Object.keys(result.accepted?.doc ?? {})).not.toContain("appState");
    expect(commits).toEqual([]);
    expect(updateAction({ id: "x", doc: { appState: {}, kurviqComments: [] } })).toBe("msg.update");
  });
});

/** a WebSocket as the ws package has it, enough for attachSocket */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: any[] = [];
  readonly closed: number[] = [];
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close(code: number) {
    this.closed.push(code);
    this.readyState = 3;
    this.emit("close");
  }
  say(message: unknown) {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("a socket before its hello (security review)", () => {
  const user = { id: "u-m", email: "m@example.com", name: "M", avatar: null };
  it("gets no answer before it joined, not even a pong, and is closed without a hello", async () => {
    const { store } = accessStore({ "u-m": "write" });
    const ws = new FakeSocket();
    attachSocket(() => new Room("s", store), ws as any, user, "write", 30);
    ws.say({ t: "ping" });
    ws.say({ t: "update", batch: { id: "b", elements: [{ el: rect("a", 5, 2), base: 1, fields: ["x"] }] } });
    await settle();
    expect(ws.sent).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(ws.closed).toEqual([4408]);
  });
  it("joins the room open at its hello (not one dropped since it opened), with its access read then", async () => {
    const { store, roles } = accessStore({ "u-m": "write" });
    let current = new Room("s", store);
    const first = current;
    const ws = new FakeSocket();
    attachSocket(() => current, ws as any, user, "write", 1_000);
    first.closeAll(4410, "This scene was moved to the trash"); // dropped before the hello
    current = new Room("s", store);
    await settle();
    ws.say({ t: "hello", v: 1 });
    await settle();
    expect(first.conns.size).toBe(0);
    expect(current.conns.size).toBe(1);
    ws.say({ t: "ping" });
    await settle();
    expect(ws.sent.at(-1)).toEqual({ t: "pong" });
    // removed while the socket waited: its hello is refused
    roles.set("u-m", null);
    const late = new FakeSocket();
    attachSocket(() => current, late as any, user, "write", 1_000);
    late.say({ t: "hello", v: 1 });
    await settle();
    expect(late.closed).toEqual([4403]);
    expect(late.sent.some((m) => m.t === "init")).toBe(false);
  });
});

describe("adding people (security review)", () => {
  const base: RoleFacts = { ownerId: OWNER, linkAccess: "write", membersEnabled: true, trashed: false, userId: ME, memberRole: null };
  it("needs Can edit by one's own entry: a role through the link can't add (and so keep access once the link is off)", () => {
    const linkOnly = { role: effectiveRole(base), signedIn: true, link: base.linkAccess, entry: entryRole(base) };
    expect(linkOnly.role).toBe("write");
    expect(allowed(linkOnly, "members.addLimited")).toBe(false);
    expect(refusalOf("write", "members.addLimited").message).toContain("added with edit access");
    const added = { ...base, memberRole: "write" as Role, linkAccess: "none" as LinkAccess };
    expect(allowed({ role: effectiveRole(added), signedIn: true, entry: entryRole(added) }, "members.addLimited")).toBe(true);
    expect(entryRole({ ...added, membersEnabled: false })).toBeNull();
    expect(entryRole({ ...base, userId: OWNER })).toBe("owner");
  });
  it("shows name and picture only once the person accepted by their own sign-in; who added whom to the owner", () => {
    const row = { email: "a@example.com", role: "read" as Role, accepted: false, name: "Anna Real", avatar: "https://x/a.png", added_by: "editor@example.com", created_at: new Date() };
    expect(memberView(row, true)).toEqual({ email: "a@example.com", role: "read", name: null, avatar: null, pending: true, addedBy: "editor@example.com" });
    expect(memberView({ ...row, accepted: true }, false)).toEqual({ email: "a@example.com", role: "read", name: "Anna Real", avatar: "https://x/a.png", pending: false });
    expect(memberNote({ email: "a@example.com", pending: true, addedBy: "editor@example.com" }, "owner@example.com")).toBe("a@example.com · invited, not signed in yet · added by editor@example.com");
    expect(memberNote({ email: "a@example.com", pending: false, addedBy: "owner@example.com" }, "Owner@example.com")).toBe("a@example.com");
    expect(sharingRights("write", false).add).toBe(false);
  });
  it("limits adds, sharing changes and new scenes per account", () => {
    let now = 0;
    const limits = new AccountLimits(() => now);
    for (let i = 0; i < LIMITS.addMember.burst; i++) {
      expect(limits.take("addMember", "u1")).toBe(true);
    }
    expect(limits.take("addMember", "u1")).toBe(false);
    expect(limits.take("addMember", "u2")).toBe(true); // per account
    expect(limits.take("sharing", "u1")).toBe(true); // per kind
    expect(() => limits.check("addMember", "u1")).toThrow("in a short time");
    now += 2_000;
    expect(limits.take("addMember", "u1")).toBe(true);
  });
  it("caps a whole day on top of the bursts, with a message that says when to try again", () => {
    let now = 0;
    const limits = new AccountLimits(() => now);
    let made = 0;
    // one new scene a second (the burst's refill) for a day: the daily cap stops it at 500
    for (let i = 0; i < 2_000; i++) {
      now += 1_000;
      try {
        limits.check("create", "u1", "createDay");
        made++;
      } catch (error) {
        expect((error as Error).message).toMatch(/at most 500 new scenes a day/);
        expect((error as { status?: number }).status).toBe(429);
      }
    }
    expect(made).toBeGreaterThanOrEqual(500);
    expect(made).toBeLessThan(520); // 2,000 s refill only ~12 more
    now += 86_400_000;
    expect(() => limits.check("create", "u1", "createDay")).not.toThrow();
    for (let i = 0; i < LIMITS.export.burst; i++) {
      limits.check("export", "u2");
    }
    expect(() => limits.check("export", "u2")).toThrow(/last hour/);
  });
  it("binds invitations only to addresses Google verified", () => {
    const idToken = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;
    expect(emailVerified({ email_verified: true })).toBe(true);
    expect(emailVerified({ email_verified: "true" })).toBe(true);
    expect(emailVerified({ email_verified: false })).toBe(false);
    expect(emailVerified({})).toBe(false);
    const user = { email: "a@example.com", name: null, avatarUrl: null };
    expect(refreshedUser(user, idToken({ email: "A@example.com", email_verified: true })).verified).toBe(true);
    expect(refreshedUser({ ...user, verified: true }, idToken({ email: "a@example.com", email_verified: false })).verified).toBe(false);
    expect(refreshedUser(user, idToken({ email: "other@example.com", email_verified: true }))).toBe(user);
    expect(refreshedUser(user, undefined)).toBe(user);
  });
});

describe("share paths without backtracking regexes", () => {
  it("finds /share at the end however many slashes follow, and a cloud link's /share anywhere", () => {
    const id = "0f8e2a6c-1b2d-4c3e-8f9a-0b1c2d3e4f5a";
    expect(splitShare("/Plan/share///", true)).toEqual({ path: "/Plan", share: true });
    expect(isShareSuffix(`/s/${id}/Plan/share/`, false)).toBe(true);
    expect(isShareSuffix(`/s/${id}/a/b/share`, false)).toBe(false);
    expect(isShareSuffix(`/s/not-an-id/Plan/share`, false)).toBe(false);
    const long = `/${"/".repeat(50_000)}x`;
    const started = performance.now();
    expect(isShareSuffix(long, false)).toBe(false);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("the read-only bar's view mode (QA: a reader made an editor stayed in view mode until a reload)", () => {
  it("holds it while read only, lets go when no longer, unless the live role still can't draw", () => {
    expect(guardedViewMode(true, false, "read")).toEqual({ set: true, held: true });
    expect(guardedViewMode(false, true, "write")).toEqual({ set: false, held: false });
    expect(guardedViewMode(false, true, null)).toEqual({ set: false, held: false }); // access back (no live session)
    expect(guardedViewMode(false, true, "comment")).toEqual({ set: null, held: false }); // the live session holds it now
    expect(guardedViewMode(false, false, "write")).toEqual({ set: null, held: false }); // never held: the user's own view mode stays
  });
});
