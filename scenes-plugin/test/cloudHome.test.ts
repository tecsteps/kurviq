// The Kurviq cloud home (src/homes/cloud.ts) over a fake /api/scenes: names
// to ids, versions, 409s for the merge, errors as HomeErrors.
import { describe, expect, it } from "vitest";

import { cloudHomeOf, withoutKnownFiles } from "../src/homes/cloud";

import type { HomeError } from "../src/homes/types";

type Call = { method: string; path: string; body: any; account: string | null };

/** a server with scenes by id; each scene's json and version */
const fakeServer = () => {
  const scenes = new Map<string, { id: string; name: string; seq: number; json: string; history: Map<number, string> }>();
  const calls: Call[] = [];
  let down = false;
  let forced: number | null = null;
  let n = 0;
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (down) {
      throw new TypeError("Failed to fetch");
    }
    if (forced !== null) {
      return reply(forced, { error: `status ${forced}` });
    }
    const url = new URL(String(input), "https://kurviq.test");
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path: url.pathname + url.search, body, account: new Headers(init.headers).get("X-Kurviq-Account") });
    const id = url.pathname.split("/")[3];
    if (url.pathname === "/api/scenes") {
      if (method === "GET") {
        return reply(200, { scenes: [...scenes.values()].map((s) => ({ id: s.id, name: s.name, version: String(s.seq), updatedAt: "2026-12-10T00:00:00Z", role: "owner", linkAccess: "none", shared: false, owner: { email: "me@example.com", name: null } })) });
      }
      if ([...scenes.values()].some((s) => s.name === body.name)) {
        return reply(409, { error: "exists", exists: true });
      }
      const scene = { id: `00000000-0000-0000-0000-${String(++n).padStart(12, "0")}`, name: body.name, seq: 1, json: body.json, history: new Map([[1, body.json]]) };
      scenes.set(scene.id, scene);
      return reply(201, { id: scene.id, name: scene.name, version: "1" });
    }
    const scene = scenes.get(id);
    if (!scene) {
      return reply(404, { error: "Scene not found" });
    }
    if (url.pathname.endsWith("/history")) {
      return reply(200, { versions: [...scene.history.keys()].reverse().map((seq) => ({ version: String(seq), at: "2026-12-10T00:00:00Z", author: "Me", agent: false })) });
    }
    if (method === "GET") {
      const at = url.searchParams.get("version");
      const json = at ? scene.history.get(Number(at)) : scene.json;
      return json === undefined ? reply(404, { error: "gone" }) : reply(200, json, { "X-Kurviq-Version": at ?? String(scene.seq) });
    }
    if (method === "PUT") {
      if (body.base !== undefined && body.base !== String(scene.seq)) {
        return reply(409, { error: "changed", remoteVersion: String(scene.seq) });
      }
      const changed = body.json !== scene.json;
      if (changed) {
        scene.seq += 1;
        scene.json = body.json;
        scene.history.set(scene.seq, body.json);
      }
      return reply(200, { version: String(scene.seq), changed });
    }
    if (method === "PATCH") {
      scene.name = body.name;
      return reply(200, { id, name: body.name, version: String(scene.seq) });
    }
    if (method === "DELETE") {
      const base = url.searchParams.get("base");
      if (base !== null && base !== String(scene.seq)) {
        return reply(409, { error: "changed", remoteVersion: String(scene.seq) });
      }
      scenes.delete(id);
      return reply(200, { ok: true });
    }
    return reply(405, { error: "no" });
  }) as typeof fetch;
  return { fetchImpl, calls, scenes, setDown: (value: boolean) => (down = value), setStatus: (status: number | null) => (forced = status) };
};

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as HomeError;
  }
  throw new Error("expected a failure");
};

describe("cloud home", () => {
  it("creates, lists, loads and saves by name", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl);
    expect(await home.save("Plan", '{"elements":[]}', "none")).toEqual({ version: "1", changed: true });
    const { scenes } = await home.list();
    expect(scenes.map((s) => [s.name, s.version])).toEqual([["Plan", "1"]]);
    expect(await home.load("Plan")).toEqual({ json: '{"elements":[]}', version: "1" });
    expect(await home.save("Plan", '{"elements":[1]}', "1")).toEqual({ version: "2", changed: true });
    expect((await home.load("Plan", "1")).json).toBe('{"elements":[]}');
    expect(server.calls.find((c) => c.method === "PUT")?.body.batch).toMatch(/^s-/);
  });

  it("answers a stale base with 409 and the version the server has", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl);
    await home.save("Plan", "a", "none");
    await home.save("Plan", "b", "1");
    const error = await failure(home.save("Plan", "c", "1"));
    expect(error.status).toBe(409);
    expect(error.remoteVersion).toBe("2");
  });

  it("saveOnce: the change id given (a resend is stored once by the room), save: a new one each time", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl);
    await home.save("Plan", "a", "none");
    await home.save("Plan", "b", "1");
    await home.saveOnce("Plan", "c", "2", "held-1");
    const batches = server.calls.filter((call) => call.method === "PUT").map((call) => (call.body as { batch?: string }).batch);
    expect(batches).toHaveLength(2);
    expect(batches[0]).toMatch(/^s-/);
    expect(batches[1]).toBe("held-1");
  });

  it("a delete or rename queued with the scene's id goes to that scene, never to another that has its name now", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl);
    await home.save("Plan", "old", "none");
    await home.list();
    const oldId = home.idFor!("Plan")!;
    expect(oldId).toMatch(/^0{8}-/);
    // another device trashes Plan and makes a new Plan (also at version 1)
    server.scenes.delete(oldId);
    const other = cloudHomeOf(server.fetchImpl);
    await other.save("Plan", "new", "none");
    await home.list();
    const error = await failure(home.remove("Plan", "1", oldId));
    expect(error.status).toBe(404); // the queued delete's scene is gone: done
    expect((await home.load("Plan")).json).toBe("new");
    expect(server.calls.filter((call) => call.method === "DELETE").map((call) => call.path)).toEqual([`/api/scenes/${oldId}?base=1`]);
    // a rename queued with the old id: refused (gone), the new Plan keeps its name
    expect((await failure(home.rename("Plan", "Renamed", oldId))).status).toBe(404);
    expect([...server.scenes.values()].map((scene) => scene.name)).toEqual(["Plan"]);
    // with the right id: done
    const newId = home.idFor!("Plan")!;
    await home.rename("Plan", "Renamed", newId);
    expect(home.idFor!("Renamed")).toBe(newId);
    expect(home.idFor!("Plan")).toBeNull();
  });

  it("a rename or delete by id updates the listing by id: the scene's other name goes, another scene's entry under the old name stays", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl);
    await home.save("Plan", "old", "none");
    await home.list();
    const oldId = home.idFor!("Plan")!;
    // elsewhere: Plan is renamed to Old Plan, and a new Plan is made
    server.scenes.get(oldId)!.name = "Old Plan";
    await cloudHomeOf(server.fetchImpl).save("Plan", "new", "none");
    await home.list();
    const newId = home.idFor!("Plan")!;
    // a rename queued here against the original scene (its id): that one is renamed
    await home.rename("Plan", "New Plan", oldId);
    expect(home.idFor!("New Plan")).toBe(oldId);
    expect(home.idFor!("Old Plan")).toBeNull();
    expect(home.idFor!("Plan")).toBe(newId);
    expect(home.sceneOf("New Plan")?.id).toBe(oldId);
    expect(home.sceneOf("Plan")?.id).toBe(newId);
    // a delete queued against it by its first name: gone by id, the new Plan stays listed
    await home.remove("Plan", undefined, oldId);
    expect(home.idFor!("New Plan")).toBeNull();
    expect(home.idFor!("Plan")).toBe(newId);
  });

  it("refuses a new scene whose name is taken, with that scene's version", async () => {
    const server = fakeServer();
    const first = cloudHomeOf(server.fetchImpl);
    const second = cloudHomeOf(server.fetchImpl);
    await first.save("Plan", "a", "none");
    const error = await failure(second.save("Plan", "b", "none"));
    expect(error).toMatchObject({ status: 409, exists: true, remoteVersion: "1" });
  });

  it("renames, deletes, and checks the base before deleting", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl);
    await home.save("Plan", "a", "none");
    await home.save("Plan", "b", "1");
    expect(await home.rename("Plan", "Roadmap")).toEqual({ version: "2" });
    expect((await home.load("Roadmap")).json).toBe("b");
    expect((await failure(home.remove("Roadmap", "1"))).remoteVersion).toBe("2");
    await home.remove("Roadmap", "2");
    expect((await home.list()).scenes).toEqual([]);
    expect((await failure(home.load("Roadmap"))).status).toBe(404);
  });

  it("lists versions for history and loads one", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl);
    await home.save("Plan", "a", "none");
    await home.save("Plan", "b", "1");
    const history = await home.history!("Plan");
    expect(history.map((h) => h.id)).toEqual(["2", "1"]);
    expect((await home.loadVersion!("Plan", history[1])).json).toBe("a");
  });

  it("is offline when the server can't be reached, and says so in the status", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl);
    server.setDown(true);
    const error = await failure(home.list());
    expect(error.offline).toBe(true);
    server.setDown(false);
    expect((await home.list()).status.online).toBe(true);
  });
});

describe("cloud home images", () => {
  it("sends an image once: later saves leave out the images the server has", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl);
    const scene = (files: string[]) => JSON.stringify({ elements: [], files: Object.fromEntries(files.map((id) => [id, { id, dataURL: "data:image/png;base64,AAAA" }])) });
    await home.save("Pics", scene(["one"]), "none");
    await home.save("Pics", scene(["one", "two"]), "1");
    const put = server.calls.filter((c) => c.method === "PUT").at(-1)!;
    expect(Object.keys(JSON.parse(put.body.json).files)).toEqual(["two"]);
  });

  it("keeps the file as it is when it isn't JSON or has no files", () => {
    expect(withoutKnownFiles("not json", new Set(["a"]))).toBe("not json");
    expect(withoutKnownFiles('{"elements":[]}', new Set(["a"]))).toBe('{"elements":[]}');
  });

  it("sends the space's account with every request", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl, () => "me@example.com");
    await home.save("A", '{"elements":[]}');
    await home.list();
    expect(server.calls.length).toBeGreaterThan(1);
    expect(server.calls.every((call) => call.account === "me@example.com")).toBe(true);
  });

  it("never answers an unknown version with the current scene", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl);
    await home.save("A", '{"elements":[]}');
    expect((await failure(home.load("A", "d41d8cd98f00b204e9800998ecf8427e"))).status).toBe(404);
    expect((await failure(home.load("A", "7"))).status).toBe(404);
    expect((await home.load("A", "1")).version).toBe("1");
  });

  it("a save against a version of a scene that is gone is a conflict, not a new scene", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl);
    const error = await failure(home.save("Gone", '{"elements":[]}', "12"));
    expect(error.status).toBe(409);
    expect(error.remoteVersion).toBeNull();
    expect(server.scenes.size).toBe(0);
    expect((await home.save("New", '{"elements":[]}', "none")).version).toBe("1");
  });

  it("deletes only at the expected version (the server checks)", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl);
    await home.save("A", '{"elements":[]}');
    await home.save("A", '{"elements":[1]}', "1");
    const error = await failure(home.remove("A", "1"));
    expect(error.status).toBe(409);
    expect(error.remoteVersion).toBe("2");
    await home.remove("A", "2");
    expect(server.calls.at(-1)?.path).toMatch(/\?base=2$/);
    expect(server.scenes.size).toBe(0);
  });

  it("only a gateway answer counts as not reachable, a 500 is a failure", async () => {
    const server = fakeServer();
    const home = cloudHomeOf(server.fetchImpl);
    server.setStatus(502);
    expect((await failure(home.list())).offline).toBe(true);
    server.setStatus(500);
    expect((await failure(home.list())).offline).toBeUndefined();
  });
});
