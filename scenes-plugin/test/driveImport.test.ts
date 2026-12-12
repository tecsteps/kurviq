// The Drive import's rules (online/server/src/importRules.ts): who imports a
// file as its scene, when nothing happens, and how a file changed in Drive is
// merged into its cloud scene (with the room's own applyBatch).
import { describe, expect, it } from "vitest";

import { freeName } from "../../scenes-mcp/sceneName.mjs";
import { applyBatch } from "../../online/server/src/room/core";
import { askGoogle, checkedOwnership, googleFileAnswer, googleTokenOf } from "../../online/server/src/googleDrive";
import { droppedText, fileStateOf, importApi, importViewOf, outcomeOf, preselected, runImports, searchWithImportView } from "../src/online/driveImport";
import { changedIds, driveElements, driveStateOf, importAction, keptAppState, mergeChanges, mergeDocOf, sameEmail, sceneNameOfFile } from "../../online/server/src/importRules";

import type { El, SceneState } from "../../online/server/src/room/core";
import type { DriveSceneFile } from "../src/online/drive";


const rect = (id: string, x = 0, version = 1, versionNonce = version): El => ({ id, type: "rectangle", x, y: 0, width: 10, height: 10, version, versionNonce, index: `a${id}`, strokeColor: "#000" });

const base = { userId: "u1", owner: true, copy: false, record: null, scene: null, md5: "a" };

describe("importAction", () => {
  it("imports a file of the user's own as its scene", () => {
    expect(importAction(base)).toBe("new");
  });
  it("does nothing for the same file again", () => {
    expect(importAction({ ...base, record: { user_id: "u1", pushed_md5: "a" }, scene: { trashed: false } })).toBe("unchanged");
  });
  it("merges a file that changed in Drive", () => {
    expect(importAction({ ...base, record: { user_id: "u1", pushed_md5: "b" }, scene: { trashed: false } })).toBe("merge");
  });
  it("imports anew when the scene was deleted for good", () => {
    expect(importAction({ ...base, record: { user_id: "u1", pushed_md5: "a" }, scene: null })).toBe("new");
  });
  it("leaves a scene in the trash alone", () => {
    expect(importAction({ ...base, record: { user_id: "u1", pushed_md5: "b" }, scene: { trashed: true } })).toBe("trashed");
  });
  it("offers only a copy of someone else's file", () => {
    expect(importAction({ ...base, owner: false })).toBe("notOwner");
    expect(importAction({ ...base, owner: false, copy: true })).toBe("copy");
  });
  it("makes a copy when asked, also of an own file", () => {
    expect(importAction({ ...base, copy: true, record: { user_id: "u1", pushed_md5: "a" }, scene: { trashed: false } })).toBe("copy");
  });
  it("refuses a file another account imported", () => {
    expect(importAction({ ...base, record: { user_id: "u2", pushed_md5: "a" }, scene: { trashed: false } })).toBe("otherAccount");
  });
});

describe("names and owners", () => {
  it("compares emails without case", () => {
    expect(sameEmail("Anna@Example.com ", "anna@example.com")).toBe(true);
    expect(sameEmail("", "")).toBe(false);
    expect(sameEmail(undefined, "a@b.c")).toBe(false);
  });
  it("takes the scene name from the file name", () => {
    expect(sceneNameOfFile("Plan.excalidraw")).toBe("Plan");
    expect(sceneNameOfFile("Plan")).toBe("Plan");
    expect(sceneNameOfFile(null)).toBe("");
  });
  it("picks a free name on a clash", () => {
    const taken = new Set(["plan", "plan (2)"]);
    expect(freeName("Plan", (name) => taken.has(name.toLowerCase()))).toBe("Plan (3)");
    expect(freeName("", () => false)).toBe("Untitled");
  });
  it("keeps only the scene settings Kurviq keeps", () => {
    expect(keptAppState({ kurviqPresentation: true, zoom: 2, viewBackgroundColor: "#fff" })).toEqual({ kurviqPresentation: true, viewBackgroundColor: "#fff" });
  });
});

describe("merging a changed file", () => {
  /** the cloud scene after the import of `drive` (the room stamped each element one higher) */
  const imported = (drive: El[]) => {
    const state: SceneState = { seq: 1, elements: new Map(drive.map((el) => [el.id, { ...el, version: el.version + 1 }])), doc: {} };
    const known = driveStateOf(drive, { viewBackgroundColor: "#fff" }, (id) => state.elements.get(id)?.version);
    return { state, known };
  };
  const stamp = () => 7;

  it("leaves elements Drive didn't change, also when the cloud changed them", () => {
    const drive = [rect("a"), rect("b")];
    const { state, known } = imported(drive);
    state.elements.set("a", { ...state.elements.get("a")!, x: 99, version: 5 });
    expect(mergeChanges(drive, known, state.elements, new Map())).toEqual([]);
    expect(changedIds(drive, known)).toEqual([]);
  });

  it("applies only what Drive changed on top of cloud changes", () => {
    const drive = [rect("a"), rect("b")];
    const { state, known } = imported(drive);
    const asImported = new Map([["a", state.elements.get("a")!]]);
    state.elements.set("a", { ...state.elements.get("a")!, strokeColor: "#f00", version: 5 });
    const later = [{ ...rect("a", 50, 2, 9) }, rect("b")];
    expect(changedIds(later, known)).toEqual(["a"]);
    const changes = mergeChanges(later, known, state.elements, asImported);
    expect(changes).toHaveLength(1);
    applyBatch(state, { id: "m", elements: changes }, { now: 1, stamp });
    expect(state.elements.get("a")).toMatchObject({ x: 50, strokeColor: "#f00" });
  });

  it("adds new elements and removes those Drive removed (unless changed in the cloud)", () => {
    const drive = [rect("a"), rect("b"), rect("c")];
    const { state, known } = imported(drive);
    state.elements.set("c", { ...state.elements.get("c")!, x: 5, version: 9 });
    const later = [rect("a"), rect("d")];
    const changes = mergeChanges(later, known, state.elements, new Map());
    applyBatch(state, { id: "m", elements: changes }, { now: 1, stamp });
    expect(state.elements.get("b")?.isDeleted).toBe(true);
    expect(state.elements.get("c")?.isDeleted).toBeFalsy();
    expect(state.elements.get("d")).toBeDefined();
  });

  it("skips an element saved again in Drive without a change", () => {
    const drive = [rect("a")];
    const { state, known } = imported(drive);
    const asImported = new Map([["a", state.elements.get("a")!]]);
    expect(mergeChanges([rect("a", 0, 3, 3)], known, state.elements, asImported)).toEqual([]);
  });

  it("an import from before Drive's elements were kept: takes Drive's element whole when its import version is not kept any more", () => {
    const drive = [rect("a")];
    const { state, known } = imported(drive);
    const [change] = mergeChanges([rect("a", 40, 2, 4)], { elements: known.elements, appState: known.appState }, state.elements, new Map());
    expect(change.fields).toBeNull();
  });

  it("compares with Drive's element as last imported, not with the cloud's (a cloud edit of another property stays, also on the next import)", () => {
    // import a black rectangle; recolour it in Kurviq; move it in Drive and import; move it again in Drive and import
    const drive = [rect("a")];
    const { state, known } = imported(drive);
    applyBatch(state, { id: "blue", elements: [{ el: { ...state.elements.get("a")!, strokeColor: "#00f", version: 3 }, base: 2 }] }, { now: 1, stamp });
    const moved = [rect("a", 10, 2, 20)];
    const first = mergeChanges(moved, known, state.elements);
    expect(first.map((change) => change.fields)).toEqual([["x"]]);
    const taken = applyBatch(state, { id: "m1", elements: first }, { now: 2, stamp });
    const after = driveStateOf(moved, {}, (id) => taken.elements.find((el) => el.id === id)?.version ?? state.elements.get(id)?.version);
    const again = [rect("a", 20, 3, 30)];
    const second = mergeChanges(again, after, state.elements);
    expect(second.map((change) => change.fields)).toEqual([["x"]]);
    applyBatch(state, { id: "m2", elements: second }, { now: 3, stamp });
    expect(state.elements.get("a")).toMatchObject({ x: 20, strokeColor: "#00f" });
  });

  it("carries only the settings Drive changed, and the comments and fonts", () => {
    const { known } = imported([rect("a")]);
    expect(mergeDocOf({ appState: { viewBackgroundColor: "#fff", kurviqPresentation: true, zoom: 3 }, kurviqComments: [], kurviqFonts: [{ id: "f" }] }, known)).toEqual({
      appState: { kurviqPresentation: true },
      kurviqComments: [],
      kurviqFonts: [{ id: "f" }],
    });
    expect(mergeDocOf({ appState: { viewBackgroundColor: "#fff" } }, known)).toEqual({ kurviqComments: [] });
  });

  it("reads only real elements from a file", () => {
    expect(driveElements([rect("a"), { id: "x" }, null]).map((el) => el.id)).toEqual(["a"]);
  });
});

// the tab's side (scenes-plugin/src/online/driveImport.ts)

const file = (fileId: string, ownerEmail = "me@example.com", md5 = "m1"): DriveSceneFile => ({ fileId, name: `Scene ${fileId}`, md5, modifiedTime: null, ownerEmail, ownerName: ownerEmail });

describe("the import dialog's files", () => {
  const imported = new Map([
    ["same", { driveFileId: "same", sceneId: "s1", sceneName: "Scene same", md5: "m1" }],
    ["moved", { driveFileId: "moved", sceneId: "s2", sceneName: "Scene moved", md5: "old" }],
  ]);
  it("tells new, unchanged, changed and others' files apart", () => {
    expect(fileStateOf(file("fresh"), "ME@example.com", imported)).toBe("new");
    expect(fileStateOf(file("same"), "me@example.com", imported)).toBe("unchanged");
    expect(fileStateOf(file("moved"), "me@example.com", imported)).toBe("changed");
    expect(fileStateOf(file("theirs", "anna@example.com"), "me@example.com", imported)).toBe("other");
  });
  it("picks the own new and changed files at first", () => {
    const files = [file("fresh"), file("same"), file("moved"), file("theirs", "anna@example.com")];
    expect([...preselected(files, "me@example.com", imported)]).toEqual(["fresh", "moved"]);
  });
});

describe("running the import", () => {
  it("reads and sends one file after the other; a failure doesn't stop the rest", async () => {
    const sent: Record<string, unknown>[] = [];
    const progress: number[] = [];
    const results = await runImports(
      [file("a"), file("b", "anna@example.com"), file("c")],
      new Set(["b"]),
      {
        read: async (fileId) => {
          if (fileId === "c") {
            throw new Error("Google Drive not reachable");
          }
          return { json: `{"id":"${fileId}"}`, md5: `md5-${fileId}` };
        },
        send: async (body) => {
          sent.push(body);
          return { ok: true, status: 200, body: { status: body.copy ? "copied" : "imported", name: String(body.name) } };
        },
      },
      (done) => progress.push(done),
    );
    expect(sent.map((body) => [body.driveFileId, body.md5, body.copy])).toEqual([
      ["a", "md5-a", false],
      ["b", "md5-b", true],
    ]);
    expect(results.map((result) => result.outcome)).toEqual(["imported", "copied", "failed"]);
    expect(results[2].message).toBe("Google Drive not reachable");
    expect(progress).toEqual([1, 2, 3]);
  });
  it("reads the server's refusals", () => {
    expect(outcomeOf(file("x"), { ok: false, status: 409, body: { error: "theirs", notOwner: true } }).outcome).toBe("notOwner");
    expect(outcomeOf(file("x"), { ok: false, status: 409, body: { error: "in the trash", trashed: true } }).outcome).toBe("skipped");
    expect(outcomeOf(file("x"), { ok: false, status: 500, body: {} })).toMatchObject({ outcome: "failed", message: "Kurviq's server answered 500" });
  });
  it("carries the entries the server left out (not valid elements) to the result, with a text for the user", () => {
    const merged = outcomeOf(file("x"), { ok: true, status: 200, body: { status: "merged", name: "X", dropped: 2 } });
    expect(merged).toMatchObject({ outcome: "merged", dropped: 2 });
    expect(droppedText(merged.dropped)).toBe("2 entries of the Drive file were left out: they are not valid elements");
    expect(droppedText(1)).toBe("1 entry of the Drive file was left out: it is not a valid element");
    const clean = outcomeOf(file("x"), { ok: true, status: 200, body: { status: "imported", name: "X", dropped: 0 } });
    expect(clean.dropped).toBeUndefined();
    expect(droppedText(clean.dropped)).toBeNull();
  });
});

describe("the dialog's address", () => {
  it("names the view in the query", () => {
    expect(importViewOf("?dialog=import")).toBe("files");
    expect(importViewOf("?slide=2&dialog=import&view=report")).toBe("report");
    expect(importViewOf("?dialog=other")).toBeNull();
    expect(searchWithImportView("?slide=2", "report")).toBe("?slide=2&dialog=import&view=report");
    expect(searchWithImportView("?slide=2&dialog=import&view=report", null)).toBe("?slide=2");
    expect(searchWithImportView("?dialog=import", null)).toBe("");
  });
});

describe("asking Google who owns a file (the server's check)", () => {
  const file = (owner: string, md5 = "ABCDEF") => googleFileAnswer(200, { owners: [{ emailAddress: owner }], md5Checksum: md5, name: "Plan.excalidraw" });

  it("the owner is Google's, compared with the signed-in account", () => {
    expect(checkedOwnership(file("Me@Example.com"), "me@example.com", "abcdef")).toEqual({ owner: true, ownerEmail: "me@example.com" });
    expect(checkedOwnership(file("anna@example.com"), "me@example.com", "abcdef")).toEqual({ owner: false, ownerEmail: "anna@example.com" });
  });
  it("refuses content that isn't Google's current one", () => {
    expect(() => checkedOwnership(file("me@example.com", "111"), "me@example.com", "abcdef")).toThrow(expect.objectContaining({ status: 409, extra: { changed: true } }));
  });
  it("tells a refusal from Google apart from Google being away", () => {
    for (const status of [401, 403, 404]) {
      expect(() => checkedOwnership(googleFileAnswer(status, {}), "me@example.com", "a")).toThrow(expect.objectContaining({ status: 403, message: "Google Drive doesn't let Kurviq read this file" }));
    }
    expect(() => checkedOwnership(googleFileAnswer(503, {}), "me@example.com", "a")).toThrow(expect.objectContaining({ status: 502, extra: { offline: true } }));
  });
  it("asks Drive with the user's token, and counts a network failure as away", async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const answer = await askGoogle("http://g.test/fake-google/", "tok123456789", "file1", (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return new Response(JSON.stringify({ owners: [{ emailAddress: "a@b.c" }], md5Checksum: "ff" }), { status: 200 });
    }) as typeof fetch);
    expect(answer).toEqual({ kind: "file", owner: "a@b.c", md5: "ff", name: null });
    expect(calls[0][0]).toBe("http://g.test/fake-google/drive/v3/files/file1?fields=owners(emailAddress)%2Cmd5Checksum%2Cname%2CappProperties&supportsAllDrives=true");
    expect((calls[0][1]?.headers as Record<string, string>).Authorization).toBe("Bearer tok123456789");
    expect(await askGoogle("http://g.test", "tok123456789", "f", (async () => { throw new TypeError("fetch failed"); }) as typeof fetch)).toEqual({ kind: "offline" });
  });
  it("needs a token", () => {
    expect(() => googleTokenOf(undefined)).toThrow(expect.objectContaining({ status: 401 }));
    expect(googleTokenOf(" ya29.abc-DEF_123 ")).toBe("ya29.abc-DEF_123");
  });
});

describe("the tab's import call", () => {
  it("sends the Google token as a header, not in the body", async () => {
    let seen: RequestInit | undefined;
    const api = importApi(() => "me@example.com", async () => "tok123456789", (async (_url: string, init?: RequestInit) => {
      seen = init;
      return new Response(JSON.stringify({ status: "imported" }), { status: 200 });
    }) as typeof fetch);
    await api.send({ driveFileId: "f" });
    expect((seen?.headers as Record<string, string>)["X-Google-Token"]).toBe("tok123456789");
    expect(String(seen?.body)).not.toContain("tok123456789");
  });
});
