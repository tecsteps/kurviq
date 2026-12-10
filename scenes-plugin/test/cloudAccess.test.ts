// Phase 4 (sharing and comments): the permission matrix of the one access
// module (online/server/src/access.ts), every actor × every action, from the
// table online/server/test/permissionMatrix.json (the HTTP / WebSocket run of
// the same table: online/server/test/permissions.mjs). Plus the sharing
// helpers of the server and the app: invites, comment reads and unread
// threads, the share dialog's URL, "Shared with me", agents on shared scenes.
import { describe, expect, it } from "vitest";

import { authorKey } from "../../scenes-mcp/sceneComments.mjs";
import { ACTION_NAMES, ACTIONS, addAction, allowed, effectiveRole, messageAction, refusalOf } from "../../online/server/src/access";
import { updateAction } from "../../online/server/src/live";
import { cleanEmail, readsOf, unreadThreads } from "../../online/server/src/sharing";
import { linkReadable, publicKey } from "../../online/server/src/publicSnapshot";
import { fileKeyAllowed } from "../../online/worker/blobs";
import { Room } from "../../online/server/src/room/room";
import { cloudSceneSpace, isCloudSceneId, isCloudSpace, ownSpaceTarget, pickSpace, sharedCloudIdOf } from "../src/spaces";
import { cloudSceneLink, isShareSuffix, sharedCloudEntries, sharingRights, splitShare } from "../src/online/cloudShareRules";
import { cloudPublicVersion, readCloudPublic } from "../src/online/cloudPublic";
import { cloudReadsOf } from "../src/comments/cloudReads";
import { mergeSeen } from "../src/comments/listRules";
import { agentEditRefusal } from "../src/online/liveRole";
import { cloudHomeOf, NO_ACCESS_TEXT, READ_ONLY_TEXT } from "../src/homes/cloud";
import matrixFile from "../../online/server/test/permissionMatrix.json";

import type { Action, Actor, LinkAccess, Role, RoleFacts } from "../../online/server/src/access";
import type { Conn, RoomStore } from "../../online/server/src/room/room";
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
};

const actorOf = (name: string): Actor | null => {
  const facts = FACTS[name];
  if (facts === "expired") {
    return null;
  }
  return { role: effectiveRole(facts), signedIn: facts.userId !== null, link: facts.linkAccess };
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
    const deps = { cloud: true, idOf: async (name: string) => (name === "Plan" ? "id-1" : null), reads: async () => ({ t: 4 }), markRead: async (sceneId: string, threads: Record<string, number>) => sent.push([sceneId, threads]) };
    const reads = cloudReadsOf(deps);
    expect(await reads.pull("Plan")).toEqual({ t: 4 });
    expect(await reads.pull("Other")).toEqual({});
    await reads.push("Plan", "t", 7);
    expect(sent).toEqual([["id-1", { t: 7 }]]);
    const local = cloudReadsOf({ ...deps, cloud: false });
    expect(await local.pull("Plan")).toEqual({});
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
    await expect(gone.list()).rejects.toMatchObject({ status: 403, message: NO_ACCESS_TEXT });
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
