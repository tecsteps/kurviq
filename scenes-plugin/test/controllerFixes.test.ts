// Fixes of the code review in the scenes controller (specs/2026-11-13-code-review-browser-controller.md),
// run on the real controller with an in-memory editor, storage and Drive (./controllerHarness.ts).
import { describe, expect, it } from "vitest";

import { controllerHarness, el, flush, offline, sceneJson, syncedScene } from "./controllerHarness";

describe("the three-way merge keeps Drive's scene settings (B36)", () => {
  it("Drive changed the background, I changed elements: both are in the merged file", async () => {
    const { controller, drive, editor } = await controllerHarness({ setup: (parts) => syncedScene(parts, "A", [el("a1")]) });
    await controller.open("A");
    await controller.syncNow({ refresh: true });
    drive.put("A", sceneJson("A", [el("a1")], { viewBackgroundColor: "#ffc9c9" }));
    editor.draw(el("mine"));
    await controller.syncNow({ refresh: true }); // diverged: merged and pushed
    await flush();
    const pushed = JSON.parse(drive.files.get("A")!.json);
    expect(pushed.appState.viewBackgroundColor).toBe("#ffc9c9");
    expect(pushed.elements.map((item: any) => item.id).sort((a: string, b: string) => a.localeCompare(b))).toEqual(["a1", "mine"]);
    expect(editor.appState.viewBackgroundColor).toBe("#ffc9c9");
  });
});

describe("a merge with nothing of mine takes Drive's version as it is", () => {
  it("a change only in how the editor writes the same content is not pushed (no new Drive version)", async () => {
    const { controller, drive, editor } = await controllerHarness({ setup: (parts) => syncedScene(parts, "A", [el("a1", { boundElements: null })]) });
    await controller.open("A");
    await controller.syncNow({ refresh: true });
    const theirs = drive.put("A", sceneJson("A", [el("a1", { boundElements: null }), el("theirs")]));
    editor.updateScene({ elements: [el("a1", { boundElements: [], version: 2, versionNonce: 7 })] }); // same content, written differently
    expect(controller.getState().dirty).toBe(true);
    drive.calls.length = 0;
    await controller.syncNow({ refresh: true });
    await flush();
    expect(drive.calls).not.toContain("save");
    expect(drive.files.get("A")!.version).toBe(theirs);
    expect(editor.getSceneElements().map((item: any) => item.id)).toEqual(["a1", "theirs"]);
    expect(controller.getState().dirty).toBe(false);
    expect(controller.statusOf("A")).toBe("synced");
  });
});

describe("renaming and deleting the open scene replace the URL (B98)", () => {
  it("rename: state.current follows, the URL is replaced", async () => {
    const { controller, drive } = await controllerHarness({ setup: (parts) => syncedScene(parts, "A", [el("a1")]) });
    await controller.open("A");
    await controller.rename("A", "Renamed");
    expect(controller.getState().current).toBe("Renamed");
    expect(controller.getState().urlMode).toBe("replace");
    expect(drive.files.has("Renamed")).toBe(true);
    await controller.open(null);
    expect(controller.getState().urlMode).toBe("push");
  });

  it("delete: the untitled scene opens in place", async () => {
    const { controller } = await controllerHarness({ setup: (parts) => syncedScene(parts, "A", [el("a1")]) });
    await controller.open("A");
    await controller.remove("A");
    expect(controller.getState().current).toBeNull();
    expect(controller.getState().urlMode).toBe("replace");
  });
});

describe("a delete or rename queued offline in a home with ids (the cloud)", () => {
  /** the fake home answers by name, and by id when one is given (as the cloud home does) */
  const withIds = (drive: any) => {
    const byId = (id: string) => [...drive.files].find(([, file]: any) => file.id === id)?.[0] as string | undefined;
    const { remove, rename } = drive.home;
    drive.home.idFor = (name: string) => drive.files.get(name)?.id ?? null;
    drive.home.remove = (name: string, base?: string | null, id?: string) => remove(id ? byId(id) ?? "(gone)" : name, base);
    drive.home.rename = (from: string, to: string, id?: string) => rename(id ? byId(id) ?? "(gone)" : from, to);
  };

  it("never deletes another scene that has the name by then (same version: versions are per scene)", async () => {
    const { controller, drive } = await controllerHarness({ setup: (parts) => syncedScene(parts, "Plan", [el("a")]) });
    withIds(drive);
    await controller.syncNow({ refresh: true });
    drive.fail.remove = offline();
    await controller.remove("Plan"); // offline: queued, with Plan's id
    // another device: Plan trashed, a new Plan with the same content (the same version)
    drive.files.delete("Plan");
    drive.put("Plan", sceneJson("Plan", [el("a")]));
    await controller.syncNow({ refresh: true });
    await flush();
    expect(controller.pendingDeletes()).toEqual([]);
    expect(drive.files.has("Plan")).toBe(true);
  });

  it("a queued rename renames that scene, never another that has its old name by then", async () => {
    const { controller, drive } = await controllerHarness({ setup: (parts) => syncedScene(parts, "Plan", [el("a")]) });
    withIds(drive);
    await controller.syncNow({ refresh: true });
    const id = drive.files.get("Plan")!.id;
    drive.fail.rename = offline();
    await controller.rename("Plan", "Plan 2"); // offline: queued, with Plan's id
    // another device renames Plan to "Old plan" and makes a new Plan
    drive.files.set("Old plan", drive.files.get("Plan")!);
    drive.files.delete("Plan");
    drive.put("Plan", sceneJson("Plan", [el("other")]));
    await controller.syncNow({ refresh: true });
    await flush();
    expect(drive.files.get("Plan 2")?.id).toBe(id);
    expect(JSON.parse(drive.files.get("Plan")!.json).elements[0].id).toBe("other");
    // the listing follows by id: the new Plan stays listed (not moved over to "Plan 2")
    expect(controller.getState().remote.map((scene: any) => scene.name).sort((a, b) => a.localeCompare(b))).toEqual(["Plan", "Plan 2"]);
  });

  it("a queued delete of a scene replaced under its name since leaves the new one listed", async () => {
    const { controller, drive } = await controllerHarness({ setup: (parts) => syncedScene(parts, "Plan", [el("a")]) });
    withIds(drive);
    await controller.syncNow({ refresh: true });
    drive.fail.remove = offline();
    await controller.remove("Plan"); // offline: queued, with Plan's id
    drive.files.delete("Plan");
    drive.put("Plan", sceneJson("Plan", [el("other")]));
    drive.fail.list = offline(); // the next sync reads no listing first: only the queued delete runs
    await controller.syncNow({ refresh: true }).catch(() => {});
    await controller.syncNow();
    await flush();
    expect(controller.pendingDeletes()).toEqual([]);
    expect(controller.getState().remote.map((scene: any) => scene.name)).toContain("Plan");
  });

  it("deleting a scene whose rename is still queued deletes the scene it was renamed from (by id), never another one that has that name now", async () => {
    const { controller, drive } = await controllerHarness({ setup: (parts) => syncedScene(parts, "Plan", [el("a")]) });
    withIds(drive);
    await controller.syncNow({ refresh: true });
    drive.fail.rename = offline();
    await controller.rename("Plan", "Plan 2"); // offline: queued, with Plan's id
    // another device renames Plan to "Old plan" and makes a new Plan
    drive.files.set("Old plan", drive.files.get("Plan")!);
    drive.files.delete("Plan");
    drive.put("Plan", sceneJson("Plan", [el("other")]));
    await controller.remove("Plan 2");
    expect(drive.files.has("Old plan")).toBe(false);
    expect(JSON.parse(drive.files.get("Plan")!.json).elements[0].id).toBe("other");
  });

  it("a base that is a version of another scene than the one under its name now: never merged into that one, the changes here are kept as a scene of their own", async () => {
    const { controller, drive, editor } = await controllerHarness({ setup: (parts) => syncedScene(parts, "Plan", [el("a")]) });
    withIds(drive);
    await controller.open("Plan");
    await controller.syncNow({ refresh: true });
    drive.put("Plan", sceneJson("Plan", [el("a"), el("x")])); // changed elsewhere meanwhile
    editor.draw(el("b"));
    await controller.syncNow({ refresh: true }); // merged and pushed: the base is a version of Plan's id
    await flush();
    const version = drive.files.get("Plan")!.version;
    // another device: Plan trashed, a new Plan whose version is the same (versions are per scene in the cloud)
    drive.files.set("Plan", { id: "file-new", json: sceneJson("Plan", [el("theirs")]), version });
    editor.draw(el("c"));
    await controller.syncNow({ refresh: true });
    await flush();
    await controller.syncNow({ refresh: true });
    await flush();
    // the new Plan has nothing of the old one
    expect(JSON.parse(drive.files.get("Plan")!.json).elements.map((item: any) => item.id)).toEqual(["theirs"]);
    expect(editor.getSceneElements().map((item: any) => item.id)).toEqual(["theirs"]);
    // the drawing made here is a scene of its own (and in the cloud as a new one)
    const kept = JSON.parse(drive.files.get("Plan (from this device)")!.json);
    expect(new Set(kept.elements.map((item: any) => item.id))).toEqual(new Set(["a", "b", "c", "x"]));
    expect(controller.getState().activity.some((entry: any) => entry.text.includes('kept as "Plan (from this device)"'))).toBe(true);
  });

  it("an offline delete after a reload (no ids known yet) goes to the scene of the base (its stored id), never to a new one under the name", async () => {
    const { controller, drive } = await controllerHarness({
      setup: (parts) => {
        syncedScene(parts, "Plan", [el("a")]);
        parts.storage.saved!.scenes.Plan.baseId = parts.drive.files.get("Plan")!.id;
      },
    });
    withIds(drive);
    const idFor = drive.home.idFor;
    drive.home.idFor = () => null; // the cloud's id map is empty after an offline reload
    drive.fail.list = offline();
    drive.fail.remove = offline();
    await controller.remove("Plan"); // queued
    // another device: Plan renamed to "Old plan", a new Plan at the same version
    const version = drive.files.get("Plan")!.version;
    drive.files.set("Old plan", drive.files.get("Plan")!);
    drive.files.set("Plan", { id: "file-new", json: sceneJson("Plan", [el("a")]), version });
    drive.home.idFor = idFor;
    await controller.syncNow({ refresh: true });
    await flush();
    expect(controller.pendingDeletes()).toEqual([]);
    expect(drive.files.get("Plan")?.id).toBe("file-new");
    expect(drive.files.has("Old plan")).toBe(false); // the scene the delete was made for
  });

  it("a queued delete whose scene is not known by id is not run by name (another scene may have the name): kept, and the user is told", async () => {
    const { controller, drive } = await controllerHarness({
      setup: (parts) => {
        const version = parts.drive.put("Plan", sceneJson("Plan", [el("a")]));
        parts.storage.saved = { current: null, baseline: null, autoSync: true, scenes: {}, pendingDeletes: { Plan: version } };
      },
    });
    withIds(drive);
    await controller.syncNow({ refresh: true });
    await flush();
    expect(controller.pendingDeletes()).toEqual([]);
    expect(drive.files.has("Plan")).toBe(true);
    expect(controller.getState().activity.some((entry: any) => entry.text.includes('"Plan" was not deleted'))).toBe(true);
  });

  it("a new scene that takes a queued delete's name keeps the deleted scene's id with its base: never saved over another scene that has the name by then", async () => {
    const { controller, drive, editor } = await controllerHarness({ setup: (parts) => syncedScene(parts, "Plan", [el("a")]) });
    withIds(drive);
    await controller.syncNow({ refresh: true });
    drive.fail.remove = offline();
    await controller.remove("Plan"); // offline: queued, with Plan's id
    // another device: Plan trashed, a new Plan at the same version
    const version = drive.files.get("Plan")!.version;
    drive.files.set("Plan", { id: "file-new", json: sceneJson("Plan", [el("theirs")]), version });
    drive.fail.list = offline();
    await controller.create("Plan", { localOnly: false }); // takes the deleted version as its base
    editor.draw(el("mine"));
    await controller.syncNow({ refresh: true }).catch(() => {});
    await flush();
    await controller.syncNow({ refresh: true });
    await flush();
    await controller.syncNow({ refresh: true });
    await flush();
    expect(drive.files.get("Plan")?.id).toBe("file-new");
    expect(JSON.parse(drive.files.get("Plan")!.json).elements.map((item: any) => item.id)).toEqual(["theirs"]);
    expect(JSON.parse(drive.files.get("Plan (from this device)")!.json).elements.map((item: any) => item.id)).toEqual(["mine"]);
  });

  it("an offline rename after a reload (no ids known yet) renames the scene of the base, never a new one under its name", async () => {
    const { controller, drive } = await controllerHarness({
      setup: (parts) => {
        syncedScene(parts, "Plan", [el("a")]);
        parts.storage.saved!.scenes.Plan.baseId = parts.drive.files.get("Plan")!.id;
      },
    });
    withIds(drive);
    const id = drive.files.get("Plan")!.id;
    const idFor = drive.home.idFor;
    drive.home.idFor = () => null;
    drive.fail.list = offline();
    drive.fail.rename = offline();
    await controller.rename("Plan", "Plan 2"); // queued
    drive.home.idFor = idFor;
    // another device renames Plan to "Old plan" and makes a new Plan
    drive.files.set("Old plan", drive.files.get("Plan")!);
    drive.files.delete("Plan");
    drive.put("Plan", sceneJson("Plan", [el("other")]));
    await controller.syncNow({ refresh: true });
    await flush();
    expect(drive.files.get("Plan 2")?.id).toBe(id);
    expect(JSON.parse(drive.files.get("Plan")!.json).elements[0].id).toBe("other");
  });

  it("a second rename of a scene whose first rename is still queued: the listing follows by id (the new scene under the old name stays listed)", async () => {
    const { controller, drive } = await controllerHarness({ setup: (parts) => syncedScene(parts, "Plan", [el("a")]) });
    withIds(drive);
    await controller.syncNow({ refresh: true });
    const id = drive.files.get("Plan")!.id;
    drive.fail.rename = offline();
    await controller.rename("Plan", "Plan 2"); // offline: queued, with Plan's id
    drive.files.set("Old plan", drive.files.get("Plan")!);
    drive.files.delete("Plan");
    drive.put("Plan", sceneJson("Plan", [el("other")]));
    await controller.rename("Plan 2", "Plan 3"); // online again, before the queued one ran
    expect(drive.files.get("Plan 3")?.id).toBe(id);
    expect(controller.getState().remote.map((scene: any) => scene.name).sort((a: string, b: string) => a.localeCompare(b))).toEqual(["Plan", "Plan 3"]);
  });

  it("the live session's scene id is the base's id (not whichever the listing has under the name by then)", async () => {
    const { controller, drive, storage } = await controllerHarness({ setup: (parts) => syncedScene(parts, "Plan", [el("a")]) });
    withIds(drive);
    await controller.open("Plan");
    controller.liveAdopt("Plan", drive.files.get("Plan")!.version, true, "file-session");
    expect(storage.saved!.scenes.Plan.baseId).toBe("file-session");
  });
});

describe("renaming onto a name whose delete is still queued (B99)", () => {
  it("a scene in Drive: the queued delete runs first, then the rename", async () => {
    const { controller, drive, storage } = await controllerHarness({
      setup: (parts) => {
        syncedScene(parts, "Plan", [el("old")]);
        syncedScene(parts, "Plan v2", [el("new")]);
      },
    });
    await controller.syncNow({ refresh: true });
    drive.fail.remove = offline();
    await controller.remove("Plan"); // offline: queued
    expect(controller.pendingDeletes()).toEqual(["Plan"]);
    await controller.rename("Plan v2", "Plan");
    expect(controller.pendingDeletes()).toEqual([]);
    expect(JSON.parse(drive.files.get("Plan")!.json).elements[0].id).toBe("new");
    expect(drive.files.has("Plan v2")).toBe(false);
    expect(storage.saved.scenes.Plan.renamedFrom).toBeUndefined();
  });

  it("offline: the delete stays queued and runs before the queued rename", async () => {
    const { controller, drive } = await controllerHarness({
      setup: (parts) => {
        syncedScene(parts, "Plan", [el("old")]);
        syncedScene(parts, "Plan v2", [el("new")]);
      },
    });
    await controller.syncNow({ refresh: true });
    drive.fail.remove = offline();
    await controller.remove("Plan");
    drive.fail.remove = offline();
    drive.fail.rename = offline();
    await controller.rename("Plan v2", "Plan");
    expect(controller.pendingDeletes()).toEqual(["Plan"]);
    await controller.syncNow({ refresh: true }); // back online
    await flush();
    expect(controller.pendingDeletes()).toEqual([]);
    expect([...drive.files.keys()]).toEqual(["Plan"]);
    expect(JSON.parse(drive.files.get("Plan")!.json).elements[0].id).toBe("new");
  });

  it("a scene not in Drive takes the deleted version over as its base", async () => {
    const { controller, drive, storage } = await controllerHarness({ setup: (parts) => syncedScene(parts, "Plan", [el("old")]) });
    await controller.syncNow({ refresh: true });
    const deleted = drive.files.get("Plan")!.version;
    drive.fail.remove = offline();
    await controller.remove("Plan");
    drive.fail.list = offline(); // still offline: the new scene isn't pushed yet
    await controller.create("Draft", { localOnly: false });
    await controller.rename("Draft", "Plan");
    expect(controller.pendingDeletes()).toEqual([]);
    expect(storage.saved.scenes.Plan).toMatchObject({ baseMd5: deleted, dirty: true });
  });
});

describe("copies get valid, free names (B100, U29)", () => {
  it("keep both: a long name is shortened, a second copy in the same minute gets (2)", async () => {
    const long = "L".repeat(95);
    const { controller, editor, exports } = await controllerHarness({ setup: (parts) => syncedScene(parts, long, [el("a1")]) });
    await controller.open(long);
    editor.draw(el("mine"));
    const first = await controller.keepBoth(long);
    editor.draw(el("again"));
    const second = await controller.keepBoth(long);
    for (const name of [first, second]) {
      expect(name.length).toBeLessThanOrEqual(100);
      expect(exports.sceneNameProblem(name)).toBeNull();
    }
    expect(second).not.toBe(first);
    expect(second.endsWith(" (2)")).toBe(true);
  });

  it("copyName shortens the name so the suffix fits", async () => {
    const { exports } = await controllerHarness();
    expect(exports.copyName("Plan", " (conflict 2026-11-13 10.00)", () => false)).toBe("Plan (conflict 2026-11-13 10.00)");
    const name = exports.copyName("x".repeat(100), " (copy)", () => false);
    expect(name).toBe(`${"x".repeat(93)} (copy)`);
  });
});

describe("a rename keeps the Drive file's listing entry (B103)", () => {
  it("file id and public flag stay with the new name", async () => {
    const { controller, drive } = await controllerHarness({
      setup: (parts) => {
        syncedScene(parts, "A", [el("a1")]);
        parts.drive.files.get("A")!.public = true;
      },
    });
    await controller.syncNow({ refresh: true });
    const id = drive.files.get("A")!.id;
    await controller.rename("A", "B");
    const item = controller.getState().list.find((entry: any) => entry.name === "B");
    expect(item).toMatchObject({ fileId: id, public: true, home: "drive" });
    expect(controller.fileIdOf("B")).toBe(id);
  });
});

describe("keep only here (B104)", () => {
  it("when Drive refuses the delete, the scene stays as it was", async () => {
    const { controller, drive, storage } = await controllerHarness({ setup: (parts) => syncedScene(parts, "A", [el("a1")]) });
    await controller.syncNow({ refresh: true });
    drive.fail.remove = Object.assign(new Error("Forbidden"), { status: 403 });
    await expect(controller.keepOnlyHere("A")).rejects.toThrow(/Forbidden/);
    expect(controller.isLocalOnly("A")).toBe(false);
    expect(storage.saved.scenes.A.baseMd5).toBe(drive.files.get("A")!.version);
  });

  it("out of Drive first, then local only", async () => {
    const { controller, drive } = await controllerHarness({ setup: (parts) => syncedScene(parts, "A", [el("a1")]) });
    await controller.syncNow({ refresh: true });
    await controller.keepOnlyHere("A");
    expect(drive.files.has("A")).toBe(false);
    expect(controller.isLocalOnly("A")).toBe(true);
    expect(controller.homeOf("A").kind).toBe("browser");
  });
});

describe("scene names (B37)", () => {
  it("names like constructor or toString are scenes like any other", async () => {
    const { controller, editor } = await controllerHarness();
    await controller.create("constructor", { localOnly: true });
    editor.draw(el("c1")); // (an empty scene is forgotten when left)
    await controller.create("toString", { localOnly: true });
    expect(controller.getState().list.map((item: any) => item.name)).toEqual(expect.arrayContaining(["constructor", "toString"]));
  });

  it("online, the names of Kurviq's pages are refused for new scenes", async () => {
    const { controller, exports } = await controllerHarness({ online: true });
    await expect(controller.create("about", { localOnly: true })).rejects.toThrow(/Kurviq's pages/);
    expect(exports.sceneNameProblem("features", true)).toMatch(/Kurviq's pages/);
    expect(exports.sceneNameProblem("About", true)).toBeNull();
    expect(exports.sceneNameProblem("about", false)).toBeNull();
  });
});

describe("the homes behind the controller", () => {
  it("each scene has one home: browser for local only and Untitled, Drive for the rest", async () => {
    const { controller } = await controllerHarness({ setup: (parts) => syncedScene(parts, "A", [el("a1")]) });
    await controller.create("Here", { localOnly: true });
    expect(controller.homeOf("Here").kind).toBe("browser");
    expect(controller.homeOf(null).kind).toBe("browser");
    expect(controller.homeOf("A").kind).toBe("drive");
  });

  it("the browser home reads and writes the local-only scenes through the controller", async () => {
    const { controller } = await controllerHarness();
    const home = controller.browserHome;
    await home.save("Moved", sceneJson("Moved", [el("m1")]), "none");
    expect(controller.isLocalOnly("Moved")).toBe(true);
    const { json, version } = await home.load("Moved");
    expect(JSON.parse(json).elements[0].id).toBe("m1");
    expect((await home.list()).scenes).toEqual([{ name: "Moved", version, updatedAt: null }]);
    await expect(home.save("Moved", json, "stale")).rejects.toMatchObject({ status: 409, remoteVersion: version });
    await home.remove("Moved", version);
    expect(controller.isLocalOnly("Moved")).toBe(false);
  });

  it("history comes from the scene's home", async () => {
    const { controller } = await controllerHarness();
    await controller.create("Here", { localOnly: true });
    expect(await controller.history("Here")).toEqual([]);
    await expect(controller.loadVersion("Here", { id: "1", at: null, author: null, agent: false })).rejects.toThrow(/keeps no older versions/);
  });
});

describe("a scene link while Drive can't be asked", () => {
  const notConnected = () => Object.assign(new Error("Google Drive is not connected"), { status: 0, offline: true, notConnected: true });

  it("signed out (not known yet at the first navigation): the scene is made", async () => {
    const { controller, drive } = await controllerHarness({ online: true });
    drive.home.list = () => Promise.reject(notConnected());
    drive.home.load = () => Promise.reject(notConnected());
    controller.setState({ sync: { ...controller.getState().sync, driveOnline: false, notConnected: false } });
    await controller.openOrCreate("Fresh plan");
    expect(controller.getState().current).toBe("Fresh plan");
    expect(controller.getState().sync.notConnected).toBe(true);
  });

  it("signed in but Drive unreachable: an error, nothing is made (it may be in Drive)", async () => {
    const { controller, drive } = await controllerHarness({ online: true });
    drive.home.list = () => Promise.reject(offline());
    drive.home.load = () => Promise.reject(offline());
    controller.setState({ sync: { ...controller.getState().sync, driveOnline: false, notConnected: false } });
    await expect(controller.openOrCreate("Somewhere in Drive")).rejects.toThrow(/never downloaded/);
    expect(controller.getState().current).not.toBe("Somewhere in Drive");
  });
});

describe("a new scene of a live home (the cloud)", () => {
  const firstChange = async (presence: string) => {
    const harness = await controllerHarness({ setup: ({ drive }) => void (drive.home.capabilities.presence = presence) });
    harness.controller.startSync();
    await harness.controller.syncNow({ refresh: true });
    await harness.controller.create("Fresh", { localOnly: false });
    harness.editor.draw(el("first"));
    await new Promise((resolve) => setTimeout(resolve, 1_400)); // NOSONAR S2925: the real debounce
    await flush();
    return harness;
  };

  it("goes to the cloud about a second after its first change (other devices can join it live)", async () => {
    const { drive } = await firstChange("live");
    expect(drive.files.has("Fresh")).toBe(true);
  });

  it("a Drive scene keeps the idle wait before its first push", async () => {
    const { drive } = await firstChange("pen");
    expect(drive.files.has("Fresh")).toBe(false);
  });
});

describe("a scene holding another open tab's unsent work (cloud live, liveHooks.holds)", () => {
  it("switched away from: its stash is the copy the live session names, and it isn't synced from here", async () => {
    const { controller, drive, editor, storage } = await controllerHarness({
      setup: (parts) => {
        syncedScene(parts, "A", [el("a1")]);
        syncedScene(parts, "B", [el("b1")]);
      },
    });
    await controller.open("A");
    await controller.syncNow({ refresh: true });
    const held = new Set(["A"]);
    controller.liveHooks = {
      owns: () => false,
      flush: async () => ({ saved: "pending", version: null, reason: "offline" }),
      holds: (name: string) => held.has(name),
      stashing: (name: string) => (name === "A" ? { elements: [el("a1"), el("theirs")], doc: {} } : null),
    };
    editor.draw(el("mine"));
    await controller.open("B");
    const stash = JSON.parse(storage.snapshots.get("A")!.json);
    expect(stash.elements.map((item: any) => item.id)).toEqual(["a1", "theirs"]);
    drive.calls.length = 0;
    await controller.syncNow({ refresh: true });
    await flush();
    expect(JSON.parse(drive.files.get("A")!.json).elements.map((item: any) => item.id)).toEqual(["a1"]);
  });

  it("a stash nobody's work any more (liveHooks.settle \"drop\"): gone, the cloud's version is pulled, nothing pushed", async () => {
    const { controller, drive, editor, storage } = await controllerHarness({
      setup: (parts) => {
        syncedScene(parts, "A", [el("a1")]);
        syncedScene(parts, "B", [el("b1")]);
      },
    });
    await controller.open("A");
    await controller.syncNow({ refresh: true });
    const settled: string[] = [];
    controller.liveHooks = {
      owns: () => false,
      flush: async () => ({ saved: "pending", version: null, reason: "offline" }),
      holds: () => false,
      settle: async (name: string) => {
        settled.push(name);
        return name === "A" ? "drop" : null;
      },
    };
    editor.draw(el("old"));
    await controller.open("B");
    expect(JSON.parse(storage.snapshots.get("A")!.json).elements.map((item: any) => item.id)).toContain("old");
    await controller.syncNow({ refresh: true });
    await flush();
    expect(settled).toContain("A");
    expect(JSON.parse(drive.files.get("A")!.json).elements.map((item: any) => item.id)).toEqual(["a1"]);
    expect(JSON.parse(storage.snapshots.get("A")!.json).elements.map((item: any) => item.id)).toEqual(["a1"]);
    expect(controller.statusOf("A")).toBe("synced");
  });
});

describe("a scene whose access is gone (QA: a removed person kept an editable scene)", () => {
  it("the home's listing refused with readOnly: the scene is read only here (no push, no comments), until access is back", async () => {
    const { controller, drive, editor } = await controllerHarness({ setup: (parts) => syncedScene(parts, "A", [el("a1")]) });
    await controller.open("A");
    await controller.syncNow({ refresh: true });
    expect(controller.canComment()).toBe(true);
    drive.fail.list = Object.assign(new Error("You no longer have access to this scene"), { status: 403, readOnly: true });
    await controller.syncNow({ refresh: true });
    expect(controller.getState().sync.readOnly).toBe("You no longer have access to this scene");
    expect(controller.canComment()).toBe(false);
    editor.draw(el("mine"));
    drive.fail.list = Object.assign(new Error("You no longer have access to this scene"), { status: 403, readOnly: true });
    drive.calls.length = 0;
    await controller.syncNow({ refresh: true });
    await flush();
    expect(drive.calls).not.toContain("save");
    await controller.syncNow({ refresh: true }); // access back: the listing answers again
    expect(controller.getState().sync.readOnly).toBeNull();
  });
});

describe("copies stored before the scene is replaced (code review round 4, A3#3, A3#5, II-5)", () => {
  /** the storage runs `during` once, while the copy whose name starts with `prefix` is written */
  const editWhileCopying = (storage: any, prefix: string, during: () => void) => {
    const set = storage.module.setSnapshot;
    let done = false;
    storage.module.setSnapshot = (name: string | null, snapshot: unknown) => {
      if (!done && name?.startsWith(prefix)) {
        done = true;
        during();
      }
      return set(name, snapshot);
    };
  };

  it("keep both: an edit made while the copy is stored goes into the copy (nothing lost), then the scene is the cloud's", async () => {
    const { controller, drive, editor } = await controllerHarness({
      setup: (parts) => {
        syncedScene(parts, "Plan", [el("a")]);
        editWhileCopying(parts.storage, "Plan (conflict", () => parts.editor.draw(el("meanwhile")));
      },
    });
    await controller.open("Plan");
    editor.draw(el("mine"));
    drive.put("Plan", sceneJson("Plan", [el("a"), el("theirs")]));
    const copy = await controller.keepBoth("Plan");
    await flush();
    const kept = JSON.parse(drive.files.get(copy)?.json ?? (await controller.sceneJson?.(copy)) ?? "null");
    expect(new Set(kept.elements.map((item: any) => item.id))).toEqual(new Set(["a", "mine", "meanwhile"]));
    expect(editor.getSceneElements().map((item: any) => item.id)).toEqual(["a", "theirs"]);
  });

  it("keep both: a copy that can't be stored leaves the scene as it is, no empty entry, and says so (the caller tries again)", async () => {
    const { controller, drive, editor, storage } = await controllerHarness({ setup: (parts) => syncedScene(parts, "Plan", [el("a")]) });
    await controller.open("Plan");
    editor.draw(el("mine"));
    drive.put("Plan", sceneJson("Plan", [el("a"), el("theirs")]));
    const set = storage.module.setSnapshot;
    storage.module.setSnapshot = (name: string | null, snapshot: unknown) => (name?.startsWith("Plan (conflict") ? Promise.reject(new Error("quota")) : set(name, snapshot));
    await expect(controller.keepBoth("Plan")).rejects.toThrow("quota");
    expect(editor.getSceneElements().map((item: any) => item.id)).toEqual(["a", "mine"]);
    expect(Object.keys(storage.saved.scenes).filter((name) => name.startsWith("Plan (conflict"))).toEqual([]);
  });

  it("another scene under the name: an edit made while the copy is stored goes into the copy before the scene is replaced", async () => {
    const withIds = (drive: any) => {
      drive.home.idFor = (name: string) => drive.files.get(name)?.id ?? null;
    };
    let editor: any;
    const { controller, drive } = await controllerHarness({
      setup: (parts) => {
        editor = parts.editor;
        syncedScene(parts, "Plan", [el("a")]);
        editWhileCopying(parts.storage, "Plan (from this device)", () => parts.editor.draw(el("meanwhile")));
      },
    });
    withIds(drive);
    await controller.open("Plan");
    await controller.syncNow({ refresh: true });
    drive.put("Plan", sceneJson("Plan", [el("a"), el("x")]));
    editor.draw(el("b"));
    await controller.syncNow({ refresh: true });
    await flush();
    const version = drive.files.get("Plan")!.version;
    drive.files.set("Plan", { id: "file-new", json: sceneJson("Plan", [el("theirs")]), version });
    editor.draw(el("c"));
    await controller.syncNow({ refresh: true });
    await flush();
    await controller.syncNow({ refresh: true });
    await flush();
    expect(editor.getSceneElements().map((item: any) => item.id)).toEqual(["theirs"]);
    const kept = JSON.parse(drive.files.get("Plan (from this device)")!.json);
    expect(new Set(kept.elements.map((item: any) => item.id))).toEqual(new Set(["a", "b", "c", "x", "meanwhile"]));
  });

  it("a queued rename of a scene whose id is known nowhere (not in the rename, not in the base): no scene is renamed by name, this one is saved as a scene of its own", async () => {
    const { controller, drive } = await controllerHarness({ setup: (parts) => syncedScene(parts, "Plan", [el("a")]) });
    drive.home.idFor = () => null;
    drive.fail.list = offline();
    drive.fail.rename = offline();
    await controller.rename("Plan", "Plan 2"); // queued, no id
    const original = drive.files.get("Plan")!.id;
    // by the sync, another scene has the name Plan
    drive.files.delete("Plan");
    drive.put("Plan", sceneJson("Plan", [el("other")]));
    drive.home.idFor = (name: string) => drive.files.get(name)?.id ?? null;
    await controller.syncNow({ refresh: true });
    await flush();
    expect(JSON.parse(drive.files.get("Plan")!.json).elements[0].id).toBe("other");
    expect(drive.files.get("Plan 2")?.id).not.toBe(original);
    expect(JSON.parse(drive.files.get("Plan 2")!.json).elements[0].id).toBe("a");
    expect(controller.getState().activity.some((entry: any) => entry.text.includes("which scene the rename was for is not known"))).toBe(true);
  });
});
