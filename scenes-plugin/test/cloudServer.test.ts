// The Kurviq server's pieces that run without a network or a database: the
// room (with a store in memory), the edge and blob signatures shared with the
// Worker, the token bucket, scene files and images, the cloud flag.
import { describe, expect, it, vi } from "vitest";

import { authorKey } from "../../scenes-mcp/sceneComments.mjs";
import { encodeUser, signBlob, signEdge, verifyBlob, verifyEdge } from "../../online/server/src/edge";
import { TokenBucket, pendingOf, personOf } from "../../online/server/src/live";
import { BatchRefused, applyBatch, rebased } from "../../online/server/src/room/core";
import { Room, StaleBase } from "../../online/server/src/room/room";
import { imageOfDataUrl, parseSceneJson, sceneJsonOf, sniffMatches } from "../../online/server/src/scenesJson";
import { backupPrefix, manifestKey, partKey } from "../../online/server/src/backup";
import { cloudFor, wrongAccount } from "../../online/worker/cloud";
import { backupKeyIsNow } from "../../online/worker/blobs";

import type { Conn, RoomStore } from "../../online/server/src/room/room";
import type { El, SceneState } from "../../online/server/src/room/core";

const rect = (id: string, x = 0, version = 1): El => ({ id, type: "rectangle", x, y: 0, width: 10, height: 10, version, versionNonce: version, index: `a${id}`, strokeColor: "#000" });

const memoryStore = (elements: El[] = []) => {
  const state: SceneState = { seq: 0, elements: new Map(elements.map((e) => [e.id, e])), doc: {} };
  const batches = new Map<string, number>();
  const commits: number[] = [];
  let fail = false;
  const store: RoomStore = {
    load: async () => ({ seq: state.seq, elements: new Map(state.elements), doc: state.doc }),
    commit: async ({ expected, batchId }) => {
      if (fail) {
        throw new Error("database down");
      }
      expect(expected).toBe(state.seq);
      state.seq += 1;
      batches.set(batchId, state.seq);
      commits.push(state.seq);
      return state.seq;
    },
    seqOfBatch: async (batchId) => batches.get(batchId) ?? null,
    landed: async (ids) => new Set(ids.filter((id) => batches.has(id))),
    changedSince: async () => [],
  };
  return { store, commits, setFail: (value: boolean) => (fail = value) };
};

const conn = (id: string, role: "owner" | "write" | "comment" | "read" = "write", userId = `u-${id}`) => {
  const sent: any[] = [];
  const closed: Array<[number, string]> = [];
  const c: Conn = {
    id,
    person: { id, userId, name: id, avatar: null, color: "#000", role },
    email: `${id}@example.com`,
    send: (message) => sent.push(message),
    close: (code, reason) => closed.push([code, reason]),
    isOpen: () => closed.length === 0,
  };
  return { c, sent, closed };
};

describe("Room", () => {
  it("commits, then tells everyone, with the new seq", async () => {
    const { store, commits } = memoryStore([rect("a")]);
    const room = new Room("s1", store);
    const one = conn("one");
    const two = conn("two");
    await room.join(one.c, null);
    await room.join(two.c, null);
    expect(one.sent[0]).toMatchObject({ t: "init", seq: 0, full: true });
    const result = await room.submit({ id: "b1", elements: [{ el: rect("a", 5, 2), base: 1, fields: ["x"] }] }, { by: "u-one", role: "write", email: null, origin: "one" });
    expect(result.seq).toBe(1);
    expect(commits).toEqual([1]);
    const applied = two.sent.find((m) => m.t === "applied");
    expect(applied).toMatchObject({ seq: 1, by: "one", batch: "b1" });
    expect(applied.elements[0].x).toBe(5);
  });

  it("answers a batch sent twice with its seq, without storing it again", async () => {
    const { store, commits } = memoryStore([rect("a")]);
    const room = new Room("s1", store);
    const batch = { id: "same", elements: [{ el: rect("a", 9, 2), base: 1 }] };
    await room.submit(batch, { by: "u-test", role: "write", email: null });
    const again = await room.submit(batch, { by: "u-test", role: "write", email: null });
    expect(again).toMatchObject({ seq: 1, duplicate: true });
    expect(commits).toEqual([1]);
  });

  it("keeps its state as it was when the commit fails", async () => {
    const memory = memoryStore([rect("a")]);
    const room = new Room("s1", memory.store);
    memory.setFail(true);
    await expect(room.submit({ id: "x", elements: [{ el: rect("a", 7, 2), base: 1 }] }, { by: "u-test", role: "write", email: null })).rejects.toThrow("database down");
    expect((await room.current()).elements.get("a")?.x).toBe(0);
    memory.setFail(false);
    const ok = await room.submit({ id: "y", elements: [{ el: rect("a", 8, 2), base: 1 }] }, { by: "u-test", role: "write", email: null });
    expect(ok.seq).toBe(1);
  });

  it("refuses elements from readers and commenters", async () => {
    const { store } = memoryStore([rect("a")]);
    const room = new Room("s1", store);
    const batch = { id: "r", elements: [{ el: rect("a", 1, 2), base: 1 }] };
    await expect(room.submit(batch, { by: "u-test", role: "read", email: "r@example.com" })).rejects.toThrow("only look");
    await expect(room.submit({ ...batch, id: "c" }, { by: "u-test", role: "comment", email: "c@example.com" })).rejects.toThrow("only comment");
  });

  it("lets a commenter add their own comment, not someone else's", async () => {
    const { store } = memoryStore([rect("a")]);
    const room = new Room("s1", store);
    const mine = await authorKey("c@example.com");
    const theirs = await authorKey("other@example.com");
    const now = Date.now();
    const comment = (id: string, key: string) => ({ id, by: { key, name: "C" }, at: now, u: now, text: "hi", pin: { x: 0, y: 0 } });
    const own = await room.submit({ id: "c1", doc: { kurviqComments: [comment("comment-1", mine)] } }, { by: "u-test", role: "comment", email: "c@example.com" });
    expect(own.seq).toBe(1);
    await expect(room.submit({ id: "c2", doc: { kurviqComments: [comment("comment-1", mine), comment("comment-2", theirs)] } }, { by: "u-test", role: "comment", email: "c@example.com" })).rejects.toThrow();
  });

  it("refuses commenters' comments dated far from now, many at once, or removing others'", async () => {
    const { store } = memoryStore();
    const room = new Room("s1", store);
    const key = await authorKey("c@example.com");
    const other = await authorKey("o@example.com");
    const now = Date.now();
    const comment = (id: string, by: string, at = now) => ({ id, by: { key: by, name: "C" }, at, u: at, text: "hi", pin: { x: 0, y: 0 } });
    const who = { by: "u-test", role: "comment" as const, email: "c@example.com" };
    await expect(room.submit({ id: "old", doc: { kurviqComments: [comment("comment-old", key, 0)] } }, who)).rejects.toThrow("too far");
    const many = Array.from({ length: 21 }, (_, i) => comment(`comment-${i}-x`, key));
    await expect(room.submit({ id: "many", doc: { kurviqComments: many } }, who)).rejects.toThrow("At most");
    await room.submit({ id: "w", doc: { kurviqComments: [comment("theirs-1", other)] } }, { by: "u-test", role: "write", email: "o@example.com" });
    // a whole scene without their comment: the merge keeps it (comments are merged by id)
    const whole = await room.submitWhole({ elements: [], appState: { viewBackgroundColor: "#ffffff" }, kurviqComments: [comment("mine-1", key)] }, "whole-1", "1", who);
    expect(whole.seq).toBe(2);
    expect((await room.current()).doc.kurviqComments?.map((c: any) => c.id).sort((a, b) => a.localeCompare(b))).toEqual(["mine-1", "theirs-1"]);
  });

  it("takes a whole scene inside the queue, refusing a stale base", async () => {
    const { store } = memoryStore([rect("a")]);
    const room = new Room("s1", store);
    const who = { by: "u-test", role: "write" as const, email: null };
    await room.submit({ id: "live", elements: [{ el: rect("a", 5, 2), base: 1 }] }, who);
    await expect(room.submitWhole({ elements: [rect("a", 0)] }, "w1", "0", who)).rejects.toBeInstanceOf(StaleBase);
    const saved = await room.submitWhole({ elements: [rect("a", 5, 3), rect("b")] }, "w2", "1", who);
    expect(saved.seq).toBe(2);
    expect([...(await room.current()).elements.keys()].sort((a, b) => a.localeCompare(b))).toEqual(["a", "b"]);
  });

  it("doesn't let readers see a change before it is stored", async () => {
    const memory = memoryStore([rect("a")]);
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const commit = memory.store.commit;
    memory.store.commit = async (args) => {
      await gate;
      return commit(args);
    };
    const room = new Room("s1", memory.store);
    const before = await room.current();
    const pending = room.submit({ id: "x", elements: [{ el: rect("a", 9, 2), base: 1 }] }, { by: "u-test", role: "write", email: null });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(before.elements.get("a")?.x).toBe(0);
    release();
    await pending;
    expect((await room.current()).elements.get("a")?.x).toBe(9);
  });

  it("doesn't keep a tab that closed while the scene loaded", async () => {
    const { store } = memoryStore();
    const room = new Room("s1", store);
    const gone = conn("gone");
    gone.c.close(1000, "bye");
    await room.join(gone.c, null);
    expect(room.idle).toBe(true);
  });

  it("sends presence to the others in one tick, not to the sender", async () => {
    vi.useFakeTimers();
    try {
      const { store } = memoryStore();
      const room = new Room("s1", store);
      const one = conn("one");
      const two = conn("two");
      await room.join(one.c, null);
      await room.join(two.c, null);
      room.presence("one", "pointer", { x: 1, y: 2 });
      room.presence("one", "pointer", { x: 3, y: 4 });
      room.presence("two", "preview", [rect("p")]);
      vi.advanceTimersByTime(60);
      const toTwo = two.sent.filter((m) => m.t === "presence");
      expect(toTwo).toHaveLength(1);
      expect(toTwo[0].updates).toEqual([{ from: "one", pointer: { x: 3, y: 4 } }]);
      expect(one.sent.find((m) => m.t === "presence").updates[0].preview[0].id).toBe("p");
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes viewports on (for those who follow), from readers too", async () => {
    vi.useFakeTimers();
    try {
      const { store } = memoryStore();
      const room = new Room("s1", store);
      const reader = conn("reader", "read");
      const other = conn("other");
      await room.join(reader.c, null);
      await room.join(other.c, null);
      room.presence("reader", "viewport", { x: 1, y: 2, width: 300, height: 200, zoom: 1 });
      vi.advanceTimersByTime(60);
      expect(other.sent.find((m) => m.t === "presence").updates).toEqual([{ from: "reader", viewport: { x: 1, y: 2, width: 300, height: 200, zoom: 1 } }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops previews from readers", async () => {
    vi.useFakeTimers();
    try {
      const { store } = memoryStore();
      const room = new Room("s1", store);
      const reader = conn("reader", "read");
      const writer = conn("writer");
      await room.join(reader.c, null);
      await room.join(writer.c, null);
      room.presence("reader", "preview", [rect("p")]);
      vi.advanceTimersByTime(60);
      expect(writer.sent.some((m) => m.t === "presence")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes the sockets of someone whose access was taken away", async () => {
    const { store } = memoryStore();
    const room = new Room("s1", store);
    const one = conn("one");
    await room.join(one.c, null);
    room.setRole("u-one", null);
    expect(one.closed[0][0]).toBe(4403);
    expect(room.idle).toBe(true);
  });

  it("tells a joining tab which of its unanswered batches it has (landed)", async () => {
    const memory = memoryStore([rect("a")]);
    const room = new Room("s1", memory.store);
    await room.submit({ id: "mine", elements: [{ el: rect("a", 7, 2), base: 1 }] }, { by: "u-test", role: "write", email: null });
    const one = conn("one");
    await room.join(one.c, null, ["mine", "never"]);
    expect(one.sent[0]).toMatchObject({ t: "init", landed: ["mine"] });
  });

  it("refuses a late copy of a batch its tab named as unanswered on reconnecting (it goes again under a new id)", async () => {
    const memory = memoryStore([rect("a")]);
    let now = 1_000;
    const room = new Room("s1", memory.store, () => now);
    const one = conn("one");
    await room.join(one.c, null, ["late"]);
    expect(one.sent[0]).toMatchObject({ t: "init", landed: [] });
    const who = { by: "u-test", role: "write" as const, email: null };
    await expect(room.submit({ id: "late", elements: [{ el: rect("a", 7, 2), base: null, fields: ["x"] }] }, who)).rejects.toThrow(BatchRefused);
    expect((await room.current()).elements.get("a")?.x).toBe(0);
    expect((await room.submit({ id: "again", elements: [{ el: rect("a", 9, 2), base: 1, fields: ["x"] }] }, who)).seq).toBe(1);
    now += 11 * 60_000; // forgotten after a while (at the next join)
    await room.join(conn("two").c, null);
    expect((await room.submit({ id: "late", elements: [{ el: rect("a", 7, 3), base: 2, fields: ["x"] }] }, who)).seq).toBe(2);
  });

  it("a commit stored though its answer was lost: the tabs get its applied when the scene is read again", async () => {
    const state: SceneState = { seq: 0, elements: new Map([["a", rect("a")]]), doc: {} };
    let lose = true;
    const store: RoomStore = {
      load: async () => ({ seq: state.seq, elements: new Map(state.elements), doc: state.doc }),
      commit: async ({ accepted }) => {
        state.seq += 1;
        for (const el of accepted.elements) {
          state.elements.set(el.id, el);
        }
        if (lose) {
          lose = false;
          throw new Error("answer lost");
        }
        return state.seq;
      },
      seqOfBatch: async () => null,
      landed: async () => new Set<string>(),
      changedSince: async () => ["a"],
    };
    const room = new Room("s1", store);
    const one = conn("one");
    await room.join(one.c, null);
    await expect(room.submit({ id: "lost", elements: [{ el: rect("a", 7, 2), base: 1 }] }, { by: "u-test", role: "write", email: null })).rejects.toThrow();
    await room.current();
    expect(one.sent.at(-1)).toMatchObject({ t: "applied", seq: 1, by: null, batch: "lost", elements: [{ id: "a", x: 7 }] });
  });

  it("a commit stored though its answer was lost, sent again under its id: the tabs get its applied right away", async () => {
    const state: SceneState = { seq: 0, elements: new Map([["a", rect("a")]]), doc: {} };
    const batches = new Map<string, number>();
    const store: RoomStore = {
      load: async () => ({ seq: state.seq, elements: new Map(state.elements), doc: state.doc }),
      commit: async ({ accepted, batchId }) => {
        state.seq += 1;
        for (const el of accepted.elements) {
          state.elements.set(el.id, el);
        }
        batches.set(batchId!, state.seq);
        throw new Error("answer lost");
      },
      seqOfBatch: async (id) => batches.get(id) ?? null,
      landed: async (ids) => new Set(ids.filter((id) => batches.has(id))),
      changedSince: async () => ["a"],
    };
    const room = new Room("s1", store);
    const one = conn("one");
    await room.join(one.c, null);
    const batch = { id: "lost", elements: [{ el: rect("a", 7, 2), base: 1 }] };
    const who = { by: "u-test", role: "write" as const, email: null };
    await expect(room.submit(batch, who)).rejects.toThrow();
    expect((await room.submit(batch, who)).seq).toBe(1);
    expect(one.sent.at(-1)).toMatchObject({ t: "applied", seq: 1, batch: "lost", elements: [{ id: "a", x: 7 }] });
  });

  it("reads the scene again after a failed commit", async () => {
    const memory = memoryStore([rect("a")]);
    const room = new Room("s1", memory.store);
    let loads = 0;
    const load = memory.store.load;
    memory.store.load = async () => {
      loads += 1;
      return load();
    };
    await room.current();
    memory.setFail(true);
    await expect(room.submit({ id: "x", elements: [{ el: rect("a", 7, 2), base: 1 }] }, { by: "u-test", role: "write", email: null })).rejects.toThrow();
    memory.setFail(false);
    await room.current();
    expect(loads).toBe(2);
  });
});

describe("edge signatures", () => {
  const user = { sub: "123", email: "a@example.com", name: "Ä Ü", avatar: "https://x/y.png" };
  const headers = (signed: Record<string, string>) => (name: string) => signed[name];

  it("carries the user to the server", async () => {
    const signed = await signEdge("secret", { method: "GET", path: "/api/scenes?x=1", user, ip: "1.2.3.4" });
    const id = await verifyEdge("secret", { method: "GET", path: "/api/scenes?x=1", header: headers(signed) });
    expect(id).toEqual({ user: { ...user, verified: false }, ip: "1.2.3.4" });
    // whether Google verified the address travels too (invitations bind only then)
    const verified = await signEdge("secret", { method: "GET", path: "/api/scenes", user: { ...user, verified: true }, ip: "" });
    expect((await verifyEdge("secret", { method: "GET", path: "/api/scenes", header: headers(verified) }))?.user?.verified).toBe(true);
  });

  it("refuses another path, method, secret, or an old signature", async () => {
    const now = Date.now();
    const signed = await signEdge("secret", { method: "GET", path: "/api/scenes", user, ip: "", now });
    expect(await verifyEdge("secret", { method: "GET", path: "/api/scenes/other", header: headers(signed) })).toBeNull();
    expect(await verifyEdge("secret", { method: "PUT", path: "/api/scenes", header: headers(signed) })).toBeNull();
    expect(await verifyEdge("other", { method: "GET", path: "/api/scenes", header: headers(signed) })).toBeNull();
    expect(await verifyEdge("secret", { method: "GET", path: "/api/scenes", header: headers(signed), now: now + 5 * 60_000 })).toBeNull();
  });

  it("refuses a user swapped in under a valid signature", async () => {
    const signed = await signEdge("secret", { method: "GET", path: "/p", user, ip: "" });
    const forged = { ...signed, "x-kurviq-user": encodeUser({ ...user, email: "evil@example.com" }) };
    expect(await verifyEdge("secret", { method: "GET", path: "/p", header: headers(forged) })).toBeNull();
  });

  it("signs signed-out requests too", async () => {
    const signed = await signEdge("secret", { method: "GET", path: "/p", user: null, ip: "" });
    expect(await verifyEdge("secret", { method: "GET", path: "/p", header: headers(signed) })).toEqual({ user: null, ip: "" });
  });

  it("ties a blob signature to its body and can't be used as an edge one", async () => {
    const body = new Uint8Array([1, 2, 3]);
    const signed = await signBlob("secret", { method: "PUT", path: "/internal/blob/files/f/x", body });
    expect(await verifyBlob("secret", { method: "PUT", path: "/internal/blob/files/f/x", header: headers(signed) })).toBe(true);
    expect(await verifyBlob("secret", { method: "DELETE", path: "/internal/blob/files/f/x", header: headers(signed) })).toBe(false);
    expect(await verifyBlob("secret", { method: "PUT", path: "/internal/blob/files/f/x", header: headers({ ...signed, "x-kurviq-blob-sha256": "0".repeat(64) }) })).toBe(false);
    const edge = await signEdge("secret", { method: "PUT", path: "/internal/blob/files/f/x", user: null, ip: "" });
    expect(await verifyBlob("secret", { method: "PUT", path: "/internal/blob/files/f/x", header: headers(edge) })).toBe(false);
  });
});

describe("TokenBucket", () => {
  it("allows a burst, then the rate", () => {
    let now = 0;
    const bucket = new TokenBucket(10, 3, () => now);
    expect([bucket.take(), bucket.take(), bucket.take(), bucket.take()]).toEqual([true, true, true, false]);
    now += 100;
    expect(bucket.take()).toBe(true);
    expect(bucket.take()).toBe(false);
  });
});

describe("personOf", () => {
  it("uses the account's name or email", () => {
    expect(personOf("c", { id: "u", email: "jo@example.com", name: "Jo Doe", avatar: null } as any, "read").name).toBe("Jo Doe");
    expect(personOf("c", { id: "u", email: "jo@example.com", name: null, avatar: null } as any, "write").name).toBe("jo");
  });
});

describe("scene files", () => {
  const png = "data:image/png;base64," + Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]).toString("base64");

  it("reads elements, settings, comments and valid images", () => {
    const parsed = parseSceneJson(
      JSON.stringify({
        elements: [rect("a")],
        appState: { name: "x", viewBackgroundColor: "#eee" },
        kurviqComments: [{ id: "c" }],
        files: { good: { id: "good", mimeType: "image/png", dataURL: png }, bad: { id: "../x", dataURL: png } },
      }),
    );
    expect(parsed.elements).toHaveLength(1);
    expect(parsed.doc.appState).toEqual({ viewBackgroundColor: "#eee" });
    expect(parsed.doc.kurviqComments).toHaveLength(1);
    expect(parsed.files.map((f) => f.id)).toEqual(["good"]);
    expect(() => parseSceneJson("[1]")).toThrow();
  });

  it("writes live elements in order, the used images and the name", () => {
    const state: SceneState = { seq: 3, elements: new Map([["b", rect("b")], ["a", { ...rect("a"), fileId: "img" }], ["gone", { ...rect("gone"), isDeleted: true }]]), doc: { kurviqComments: [] } };
    const json = JSON.parse(sceneJsonOf(state, "My scene", new Map([["img", { id: "img", mimeType: "image/png", dataURL: png }], ["unused", { id: "unused", mimeType: "image/png", dataURL: png }]])));
    expect(json.elements.map((e: El) => e.id)).toEqual(["a", "b"]);
    expect(Object.keys(json.files)).toEqual(["img"]);
    expect(json.appState.name).toBe("My scene");
    expect(json.kurviqComments).toBeUndefined();
  });

  it("keeps only images that are what they say", () => {
    expect(imageOfDataUrl(png)?.mime).toBe("image/png");
    expect(imageOfDataUrl("data:image/png;base64," + Buffer.from("<script>").toString("base64"))).toBeNull();
    expect(imageOfDataUrl("data:text/html;base64,PGgxPg==")).toBeNull();
    expect(sniffMatches("image/svg+xml", new TextEncoder().encode("  <svg xmlns='…'/>"))).toBe(true);
    expect(sniffMatches("image/jpeg", new Uint8Array([0xff, 0xd8, 0xff, 0]))).toBe(true);
    expect(sniffMatches("image/gif", new Uint8Array([1]))).toBe(false);
  });
});

describe("backupPrefix", () => {
  it("names a backup by its UTC time", () => {
    const prefix = backupPrefix(new Date("2026-12-10T07:05:00Z"));
    expect(prefix).toBe("db/2026/12/10/0705");
    expect(partKey(prefix, 3)).toBe("db/2026/12/10/0705/003.age");
    expect(manifestKey(prefix)).toBe("db/2026/12/10/0705/manifest.json");
  });
});

describe("backupKeyIsNow", () => {
  it("takes only backup keys near the Worker's clock", () => {
    const now = Date.UTC(2026, 11, 10, 7, 5);
    expect(backupKeyIsNow("db/2026/12/10/0705.dump.age", now)).toBe(true);
    expect(backupKeyIsNow("db/2026/12/10/0650.dump.age", now)).toBe(true);
    expect(backupKeyIsNow("db/2026/12/11/0705.dump.age", now)).toBe(false);
    expect(backupKeyIsNow("db/../x", now)).toBe(false);
  });

  it("takes a backup's parts and manifest, written up to 3 hours after it started, never ahead", () => {
    const now = Date.UTC(2026, 11, 10, 7, 5);
    expect(backupKeyIsNow("db/2026/12/10/0705/000.age", now)).toBe(true);
    expect(backupKeyIsNow("db/2026/12/10/0410/999.age", now)).toBe(true);
    expect(backupKeyIsNow("db/2026/12/10/0404/manifest.json", now)).toBe(false);
    expect(backupKeyIsNow("db/2026/12/10/0600/manifest.json", now)).toBe(true);
    expect(backupKeyIsNow("db/2026/12/10/0725/000.age", now)).toBe(false);
    expect(backupKeyIsNow("db/2026/12/10/0705/0000.age", now)).toBe(false);
    expect(backupKeyIsNow("db/2026/12/10/0705/1000000.age", now)).toBe(false);
    expect(backupKeyIsNow("db/2026/12/10/0705/other.json", now)).toBe(false);
  });
});

describe("a backup's part numbers", () => {
  it("go on past 999 (1000, …) in the writer's keys, and the Worker takes them", () => {
    const now = Date.UTC(2026, 11, 10, 7, 5);
    const prefix = backupPrefix(new Date(now));
    expect([998, 999, 1000, 1001, 999_999].map((index) => partKey(prefix, index).slice(prefix.length + 1))).toEqual(["998.age", "999.age", "1000.age", "1001.age", "999999.age"]);
    for (const index of [0, 999, 1000, 123_456, 999_999]) {
      expect(backupKeyIsNow(partKey(prefix, index), now)).toBe(true);
    }
    expect(() => partKey(prefix, 1_000_000)).toThrow();
  });
});

describe("cloudFor", () => {
  it("is off by default, for the owners in owner mode, for everyone signed in when on", () => {
    expect(cloudFor({}, "a@example.com")).toBe(false);
    expect(cloudFor({ CLOUD_SCENES: "owner", CLOUD_OWNERS: "A@example.com, b@example.com" }, "a@example.com")).toBe(true);
    expect(cloudFor({ CLOUD_SCENES: "owner", CLOUD_OWNERS: "b@example.com" }, "a@example.com")).toBe(false);
    expect(cloudFor({ CLOUD_SCENES: "on" }, "x@example.com")).toBe(true);
    expect(cloudFor({ CLOUD_SCENES: "on" }, null)).toBe(false);
  });
});

describe("the Worker's account check", () => {
  const user = { sub: "1", email: "Me@Example.com", name: "Me", avatar: null } as never;
  const request = (account?: string) => new Request("https://kurviq.test/api/scenes", { headers: account ? { "X-Kurviq-Account": account } : {} });
  it("lets requests of the signed-in account through (any case), and requests without the header", () => {
    expect(wrongAccount(request("me@example.com"), user)).toBe(false);
    expect(wrongAccount(request(), user)).toBe(false);
    expect(wrongAccount(request(), null)).toBe(false);
  });
  it("refuses a tab of another account, and a tab of an account when nobody is signed in", () => {
    expect(wrongAccount(request("alice@example.com"), user)).toBe(true);
    expect(wrongAccount(request("me@example.com"), null)).toBe(true);
  });
});

describe("room core", () => {
  const draw = { now: 1, stamp: () => 5 };
  const state = (elements: El[]): SceneState => ({ seq: 0, elements: new Map(elements.map((e) => [e.id, e])), doc: {} });

  it("a change without a base but with named properties sets only those (a re-sent batch can't undo someone's newer edit)", () => {
    const stored = { ...rect("a", 30, 9), strokeColor: "#f00" };
    const merged = rebased(stored, { el: { ...rect("a", 0, 2), strokeColor: "#00f" }, base: null, fields: ["strokeColor"] });
    expect(merged).toMatchObject({ x: 30, strokeColor: "#00f" });
  });

  it("refuses bound element changes that aren't {id, type} items", () => {
    const s = state([{ ...rect("a"), boundElements: [] }, rect("t")]);
    const change = (bound: unknown) => applyBatch(s, { id: "b", elements: [{ el: rect("a", 0, 2), base: 0, fields: ["boundElements"], bound: bound as never }] }, draw);
    expect(() => change({ add: [{ id: 3, type: "arrow" }] })).toThrow(BatchRefused);
    expect(() => change({ add: ["x"] })).toThrow(BatchRefused);
    expect(() => change({ add: [{ id: "t", type: "text" }], remove: [7] })).toThrow(BatchRefused);
    expect(change({ add: [{ id: "t", type: "text" }], remove: [] }).elements.find((el) => el.id === "a")?.boundElements).toEqual([{ id: "t", type: "text" }]);
  });
});

describe("pendingOf", () => {
  it("keeps valid batch ids, at most 2,000", () => {
    expect(pendingOf(["a", 3, "", "b", null])).toEqual(["a", "b"]);
    expect(pendingOf("a")).toEqual([]);
    expect(pendingOf(Array.from({ length: 2_300 }, (_, i) => `b${i}`))).toHaveLength(2_000);
  });
});
