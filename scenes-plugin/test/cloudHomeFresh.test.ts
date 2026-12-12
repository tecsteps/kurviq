// The cloud home in Kurviq's server tab (src/homes/cloud.ts, fresh: true;
// concept §4, A13/A15): every operation resolves the scene's id from a listing
// read for it (a rename elsewhere, then another scene taking the old name, is
// never confused), a rename and a trash name the version they act on (?base=),
// and an agent's edit is saved to the scene id it read under the batch id of
// its request (X-Kurviq-Batch: agent:<requestId>, contract 6).
import { describe, expect, it } from "vitest";

import { agentBatchOf, cloudHomeOf } from "../src/homes/cloud";

type Scene = { id: string; name: string; seq: number; json: string };

const fakeServer = (initial: Scene[]) => {
  const scenes = new Map(initial.map((scene) => [scene.id, { ...scene }]));
  const calls: Array<{ method: string; path: string; body: any; batch: string | null }> = [];
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), "https://kurviq.test");
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, path: url.pathname + url.search, body, batch: new Headers(init.headers).get("X-Kurviq-Batch") });
    if (url.pathname === "/api/scenes") {
      if (method === "GET") {
        return reply(200, {
          scenes: [...scenes.values()].map((s) => ({ id: s.id, name: s.name, version: String(s.seq), updatedAt: "2026-12-12T00:00:00Z", role: "owner", linkAccess: "none", shared: false, owner: { email: "ann@example.test", name: null } })),
        });
      }
      const made = { id: `id-new-${scenes.size}`, name: body.name, seq: 1, json: body.json };
      scenes.set(made.id, made);
      return reply(201, { id: made.id, version: "1" });
    }
    const scene = scenes.get(url.pathname.split("/")[3]);
    if (!scene) {
      return reply(404, { error: "Scene not found" });
    }
    const base = url.searchParams.get("base");
    if ((method === "PATCH" || method === "DELETE") && base !== null && base !== String(scene.seq)) {
      return reply(409, { error: "The scene changed in the meantime", remoteVersion: String(scene.seq) });
    }
    if (method === "GET") {
      return reply(200, scene.json, { "X-Kurviq-Version": String(scene.seq) });
    }
    if (method === "PUT") {
      scene.seq += 1;
      scene.json = body.json;
      return reply(200, { version: String(scene.seq), changed: true });
    }
    if (method === "PATCH") {
      scene.name = body.name;
      return reply(200, { id: scene.id, name: scene.name, version: String(scene.seq) });
    }
    scenes.delete(scene.id);
    return reply(200, { ok: true });
  }) as unknown as typeof fetch;
  return { scenes, calls, fetchImpl };
};

const json = (name: string) => JSON.stringify({ type: "excalidraw", elements: [], appState: { name }, files: {} });

const listings = (calls: Array<{ method: string; path: string }>) => calls.filter((call) => call.method === "GET" && call.path === "/api/scenes").length;

describe("the server tab's cloud home: fresh listings, ids, versions", () => {
  it("every operation reads the listing again (nothing remembered between operations)", async () => {
    const server = fakeServer([{ id: "id-a", name: "Plan", seq: 3, json: json("Plan") }]);
    const home = cloudHomeOf(server.fetchImpl, () => "ann@example.test", () => null, { fresh: true });
    await home.load("Plan");
    await home.load("Plan");
    expect(listings(server.calls)).toBe(2);
    // without fresh (a user's tab), the id is remembered
    const userServer = fakeServer([{ id: "id-a", name: "Plan", seq: 3, json: json("Plan") }]);
    const userHome = cloudHomeOf(userServer.fetchImpl);
    await userHome.load("Plan");
    await userHome.load("Plan");
    expect(listings(userServer.calls)).toBe(1);
  });

  it("a scene renamed elsewhere and its old name taken by another: the next operation reaches the new one", async () => {
    const server = fakeServer([{ id: "id-a", name: "Plan", seq: 1, json: json("Plan") }]);
    const home = cloudHomeOf(server.fetchImpl, () => null, () => null, { fresh: true });
    expect((await home.loadWithId("Plan")).id).toBe("id-a");
    // elsewhere: "Plan" → "Plan old", and a new scene called "Plan"
    server.scenes.get("id-a")!.name = "Plan old";
    server.scenes.set("id-b", { id: "id-b", name: "Plan", seq: 7, json: json("Plan") });
    const again = await home.loadWithId("Plan");
    expect(again).toMatchObject({ id: "id-b", version: "7" });
  });

  it("rename and trash name the listed version (?base=); moved on meanwhile: 409, nothing changed", async () => {
    const server = fakeServer([
      { id: "id-a", name: "Plan", seq: 4, json: json("Plan") },
      { id: "id-c", name: "Old", seq: 2, json: json("Old") },
    ]);
    const home = cloudHomeOf(server.fetchImpl, () => null, () => null, { fresh: true });
    await home.rename("Plan", "Plan 2");
    expect(server.calls.at(-1)).toMatchObject({ method: "PATCH", path: "/api/scenes/id-a?base=4", body: { name: "Plan 2" } });
    await home.remove("Old");
    expect(server.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/api/scenes/id-c?base=2" });
    expect(server.scenes.has("id-c")).toBe(false);
    // an agent's own base wins over the listed one
    server.scenes.set("id-d", { id: "id-d", name: "Draft", seq: 9, json: json("Draft") });
    await expect(home.remove("Draft", "8")).rejects.toMatchObject({ status: 409 });
    expect(server.scenes.has("id-d")).toBe(true);
  });

  it("a user's tab (not fresh) renames without ?base= as before", async () => {
    const server = fakeServer([{ id: "id-a", name: "Plan", seq: 4, json: json("Plan") }]);
    const home = cloudHomeOf(server.fetchImpl);
    await home.rename("Plan", "Plan 2");
    expect(server.calls.at(-1)).toMatchObject({ method: "PATCH", path: "/api/scenes/id-a" });
  });
});

describe("an agent's edit: to the scene it read, under its request's batch id", () => {
  it("agentBatchOf: agent:<requestId> for ids the server takes (≤ 64 of [A-Za-z0-9_.:-])", () => {
    expect(agentBatchOf("edit-abc_1.2:3")).toBe("agent:edit-abc_1.2:3");
    expect(agentBatchOf("x".repeat(64))).toBe(`agent:${"x".repeat(64)}`);
    expect(agentBatchOf("x".repeat(65))).toBeNull();
    expect(agentBatchOf("with space")).toBeNull();
    expect(agentBatchOf(undefined)).toBeNull();
    expect(agentBatchOf("")).toBeNull();
  });

  it("savePinned: PUT to the pinned id with X-Kurviq-Batch and the same batch in the body; sent twice, the same batch", async () => {
    const server = fakeServer([{ id: "id-a", name: "Plan", seq: 2, json: json("Plan") }]);
    const home = cloudHomeOf(server.fetchImpl, () => null, () => null, { fresh: true });
    const read = await home.loadWithId("Plan");
    // renamed meanwhile, another scene took the name: the edit still goes to the scene that was read
    server.scenes.get("id-a")!.name = "Plan old";
    server.scenes.set("id-b", { id: "id-b", name: "Plan", seq: 1, json: json("Plan") });
    const pin = { id: read.id, batch: agentBatchOf("edit-1") };
    await home.savePinned("Plan", json("Plan"), read.version, "agent", pin);
    const put = server.calls.at(-1)!;
    expect(put).toMatchObject({ method: "PUT", path: "/api/scenes/id-a", batch: "agent:edit-1", body: { batch: "agent:edit-1", base: "2", kind: "agent" } });
    await home.savePinned("Plan", json("Plan"), "3", "agent", pin);
    expect(server.calls.at(-1)).toMatchObject({ batch: "agent:edit-1", body: { batch: "agent:edit-1" } });
  });

  it("without a usable request id: a random batch and no header (as before)", async () => {
    const server = fakeServer([{ id: "id-a", name: "Plan", seq: 2, json: json("Plan") }]);
    const home = cloudHomeOf(server.fetchImpl);
    await home.savePinned("Plan", json("Plan"), "2", "agent", { batch: null });
    expect(server.calls.at(-1)!.batch).toBeNull();
    expect(server.calls.at(-1)!.body.batch).toMatch(/^s-/);
    await home.save("Plan", json("Plan"), "3", "agent");
    expect(server.calls.at(-1)!.batch).toBeNull();
  });
});
