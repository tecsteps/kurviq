// The trash of Kurviq cloud and the scene panel's addresses
// (src/online/cloudTrash.ts, src/panelRoute.ts): the URLs of the trash, its
// "Delete forever" confirmation, the panel and a History version; the
// countdown in words; the trash's API calls.
import { afterEach, describe, expect, it, vi } from "vitest";

import { deletedInText, searchWithTrash, trashApi, TrashError, trashViewOf } from "../src/online/cloudTrash";
import { dropPanelVersion, panelRouteOf, searchWithPanel, showPanel } from "../src/panelRoute";

describe("the trash's addresses", () => {
  it("reads the trash and its confirmation from the query", () => {
    expect(trashViewOf("")).toBeNull();
    expect(trashViewOf("?dialog=settings")).toBeNull();
    expect(trashViewOf("?dialog=trash")).toEqual({ scene: null });
    expect(trashViewOf("?dialog=trash&scene=abc")).toEqual({ scene: "abc" });
  });

  it("opens and closes it, other dialogs closed, the rest kept", () => {
    expect(searchWithTrash("?slide=2&dialog=settings&view=export", { scene: null })).toBe("?slide=2&dialog=trash");
    expect(searchWithTrash("?dialog=trash", { scene: "s1" })).toBe("?dialog=trash&scene=s1");
    expect(searchWithTrash("?dialog=trash&scene=s1", { scene: null })).toBe("?dialog=trash");
    expect(searchWithTrash("?dialog=trash&scene=s1&slide=3", null)).toBe("?slide=3");
    expect(searchWithTrash("?dialog=trash", null)).toBe("");
  });
});

describe("when a trashed scene goes for good, in words", () => {
  const now = Date.UTC(2026, 11, 11, 12);
  const inDays = (days: number) => new Date(now + days * 86_400_000).toISOString();

  it("counts whole days", () => {
    expect(deletedInText(inDays(30), now)).toBe("in 30 days");
    expect(deletedInText(inDays(1.5), now)).toBe("in 2 days");
    expect(deletedInText(inDays(1), now)).toBe("tomorrow");
    expect(deletedInText(inDays(0.2), now)).toBe("tomorrow");
    expect(deletedInText(inDays(0), now)).toBe("today");
    expect(deletedInText(inDays(-1), now)).toBe("today");
  });
});

describe("the trash's API", () => {
  const scene = { id: "id-1", name: "Old plan", updatedAt: "2026-12-01T00:00:00Z", trashedAt: "2026-12-02T00:00:00Z", deleteAt: "2027-01-01T00:00:00Z" };

  const fake = (status: number, body: unknown) => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    return { calls, api: trashApi(() => "me@example.test", fetchImpl) };
  };

  it("lists, restores and deletes for good as the tab's account", async () => {
    const listing = fake(200, { scenes: [scene, { ...scene, id: "not-trashed", trashedAt: undefined }] });
    expect(await listing.api.list()).toEqual([scene]);
    expect(listing.calls[0].url).toBe("/api/scenes?trash=1");
    expect((listing.calls[0].init.headers as Record<string, string>)["X-Kurviq-Account"]).toBe("me@example.test");

    const restoring = fake(200, { id: "id-1", name: "Old plan" });
    await restoring.api.restore("id-1");
    expect(restoring.calls[0]).toMatchObject({ url: "/api/scenes/id-1", init: { method: "PATCH", body: JSON.stringify({ trashed: false }) } });

    const deleting = fake(200, { ok: true });
    await deleting.api.deleteForever("id-1");
    expect(deleting.calls[0]).toMatchObject({ url: "/api/scenes/id-1?forever=1", init: { method: "DELETE" } });
  });

  it("says what the server said, and when it can't be reached", async () => {
    const clash = fake(409, { error: 'A scene named "Old plan" already exists' });
    await expect(clash.api.restore("id-1")).rejects.toMatchObject({ message: 'A scene named "Old plan" already exists', status: 409 });
    const offline = trashApi(() => null, (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch);
    const error = await offline.list().catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(TrashError);
    expect((error as TrashError).status).toBe(0);
  });
});

describe("the scene panel's addresses", () => {
  it("reads the panel and the version opened in its History", () => {
    expect(panelRouteOf("")).toEqual({ scene: false, version: null });
    expect(panelRouteOf("?panel=scene")).toEqual({ scene: true, version: null });
    expect(panelRouteOf("?panel=scene&history=12")).toEqual({ scene: true, version: "12" });
    // a version without the panel means nothing
    expect(panelRouteOf("?history=12")).toEqual({ scene: false, version: null });
  });

  it("opens and closes them, the rest kept", () => {
    expect(searchWithPanel("?slide=2", { scene: true, version: null })).toBe("?slide=2&panel=scene");
    expect(searchWithPanel("?panel=scene", { scene: true, version: "rev-1" })).toBe("?panel=scene&history=rev-1");
    expect(searchWithPanel("?panel=scene&history=rev-1&slide=2", null)).toBe("?slide=2");
  });

  describe("in the browser's history", () => {
    const location = new URL("https://kurviq.com/Plan?slide=2");
    const pushState = vi.fn((_state: unknown, _title: string, url: string) => {
      const next = new URL(url, location);
      location.search = next.search;
    });
    const replaceState = vi.fn(pushState);
    const dispatchEvent = vi.fn();
    (globalThis as any).window = { location, history: { pushState, replaceState, state: null }, dispatchEvent };
    (globalThis as any).Event = class {
      constructor(readonly type: string) {}
    };
    afterEach(() => vi.clearAllMocks());

    it("pushes an entry for each step (Back goes one back), and tells the app", () => {
      showPanel({ scene: true, version: null });
      showPanel({ scene: true, version: "7" });
      expect(pushState).toHaveBeenCalledTimes(2);
      expect(location.search).toBe("?slide=2&panel=scene&history=7");
      expect(dispatchEvent).toHaveBeenCalledTimes(2);
      showPanel({ scene: true, version: "7" });
      expect(pushState).toHaveBeenCalledTimes(2); // nothing changed: no entry
    });

    it("drops the version when another scene opens, in place, the panel staying", () => {
      dropPanelVersion();
      expect(replaceState).toHaveBeenCalledTimes(1);
      expect(location.search).toBe("?slide=2&panel=scene");
      dropPanelVersion();
      expect(replaceState).toHaveBeenCalledTimes(1);
    });
  });
});
