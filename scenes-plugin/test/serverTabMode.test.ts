// Kurviq's server tab in the app (src/serverTabMode.ts, concept §4): switched on
// synchronously by ?server-tab=1 or the browser service's seed; whom it works
// for only from the server's answer (serverTab: true, the account's own cloud
// space), else it stops; and what agents may do through it (the last line after
// the tools and the hub): every command the tools send, the refused ones and
// the refused argument combinations.
import { describe, expect, it } from "vitest";

import { SERVER_TAB_INFO, serverTabIdentity, serverTabRefusal, serverTabRequested } from "../src/serverTabMode";

const store = (values: Record<string, string>) => (key: string) => values[key] ?? null;

describe("server-tab mode is asked for at load", () => {
  it("by ?server-tab=1 or the seeded localStorage key, nothing else", () => {
    expect(serverTabRequested("?server-tab=1", store({}))).toBe(true);
    expect(serverTabRequested("?dialog=agents&server-tab=1", store({}))).toBe(true);
    expect(serverTabRequested("", store({ "kurviq-server-tab": "1" }))).toBe(true);
    expect(serverTabRequested("", store({}))).toBe(false);
    expect(serverTabRequested("?server-tab=0", store({}))).toBe(false);
    expect(serverTabRequested("?server-tab=true", store({ "kurviq-server-tab": "0" }))).toBe(false);
  });

  it("a storage that throws (blocked) means no", () => {
    expect(
      serverTabRequested("", () => {
        throw new Error("blocked");
      }),
    ).toBe(false);
  });
});

describe("whom the server tab works for", () => {
  const me = { signedIn: true, enabled: true, consented: true, serverTab: true, user: { id: "u1", email: "Ann@Example.test", name: "Ann" } };

  it("the account of a server-tab session, in its own cloud space", () => {
    expect(serverTabIdentity(me, "c:ann@example.test")).toEqual({ user: { email: "Ann@Example.test", name: "Ann", avatarUrl: null } });
    const withSub = serverTabIdentity({ ...me, user: { ...me.user, sub: "g-1", avatarUrl: "https://x/a.png" } }, "c:ann@example.test");
    expect(withSub).toEqual({ user: { email: "Ann@Example.test", name: "Ann", avatarUrl: "https://x/a.png", sub: "g-1" } });
  });

  it("stops without serverTab: true (a user's session, signed out, an old server)", () => {
    expect(serverTabIdentity({ ...me, serverTab: undefined }, "c:ann@example.test")).toEqual({ stop: "not a server tab" });
    expect(serverTabIdentity({ ...me, serverTab: "true" }, "c:ann@example.test")).toEqual({ stop: "not a server tab" });
    expect(serverTabIdentity({ signedIn: false }, "c:ann@example.test")).toEqual({ stop: "not a server tab" });
    expect(serverTabIdentity(null, "c:ann@example.test")).toEqual({ stop: "not a server tab" });
    expect(serverTabIdentity("nonsense", "c:ann@example.test")).toEqual({ stop: "not a server tab" });
  });

  it("stops without an account, or without Kurviq cloud agreed", () => {
    expect(serverTabIdentity({ ...me, user: null }, "c:ann@example.test")).toEqual({ stop: "no account" });
    expect(serverTabIdentity({ ...me, user: { email: 5 } }, "c:ann@example.test")).toEqual({ stop: "no account" });
    expect(serverTabIdentity({ ...me, consented: false }, "c:ann@example.test")).toEqual({ stop: "Kurviq cloud is not on for the account" });
    expect(serverTabIdentity({ ...me, enabled: false }, "c:ann@example.test")).toEqual({ stop: "Kurviq cloud is not on for the account" });
  });

  it("stops when the tab is not in that account's own cloud space", () => {
    const stop = { stop: "the tab is not in the account's cloud space" };
    expect(serverTabIdentity(me, "c:bob@example.test")).toEqual(stop);
    expect(serverTabIdentity(me, "a:ann@example.test")).toEqual(stop); // its Drive space
    expect(serverTabIdentity(me, "")).toEqual(stop); // the signed-out space (no seed)
    expect(serverTabIdentity(me, "k:0b7a3c6e-1d2f-4a5b-8c9d-0e1f2a3b4c5d")).toEqual(stop); // a shared cloud scene
  });
});

describe("what a server tab runs (the tool and argument policy, last line)", () => {
  /** what the tools send for the allowed tools (scenes-mcp/tools.mjs, detached mode) */
  const allowed = [
    { type: "status" }, // app_status
    { type: "ping" }, // app_status health
    { type: "flush", name: "Plan" }, // read_scene, edit_scene, … (sceneHome)
    { type: "http", request: { method: "GET", path: "/api/scenes" } }, // list_scenes
    { type: "http", request: { method: "GET", path: "/api/scenes/Plan?lean=1" } }, // read_scene, get_scene
    { type: "http", request: { method: "GET", path: "/api/scenes/Plan/agent-version" } }, // userChanges
    { type: "http", request: { method: "GET", path: "/api/scenes/Plan?md5=12" } }, // a version
    { type: "http", request: { method: "PUT", path: "/api/scenes/New", headers: { "X-Base-Md5": "none" } } }, // save_scene (new), clone_scene
    { type: "http", request: { method: "PUT", path: "/api/scenes/New", headers: { "x-base-sha": "none" } } }, // old header name
    { type: "http", request: { method: "POST", path: "/api/scenes/Plan/rename" } }, // rename_scene
    { type: "http", request: { method: "DELETE", path: "/api/scenes/Plan" } }, // delete_scene (trash)
    { type: "scene-edit", name: "Plan", requestId: "edit-1" }, // edit_scene
    { type: "render", sceneName: "Plan" }, // view_scene by name
    { type: "render", scene: { elements: [] } }, // pictures of edits, create_view
    { type: "convert", elements: [] }, // create_view, save_scene
    { type: "deck-check", elements: [], deck: "Plan" }, // validate_deck
    { type: "measure", items: [] }, // measure_text
    { type: "slides-html", elements: [], deck: "Plan" },
    { type: "add-font", name: "Inter" }, // add_font
    { type: "upload", file: { id: "f", mimeType: "image/png", dataURL: "data:" } },
    { type: "upload-payload", payload: { id: "p", json: "{}" } },
    { type: "payload", id: "p" },
    { type: "checkpoint-save", id: "c", data: {} }, // create_view checkpoints
    { type: "checkpoint-load", id: "c" },
  ];

  it("every command of the allowed tools runs", () => {
    for (const command of allowed) {
      expect(serverTabRefusal(command), JSON.stringify(command)).toBeNull();
    }
  });

  it("refuses opening, the open canvas, local-only scenes, short links and conflicts with a clear text", () => {
    const refused: Record<string, RegExp> = {
      open: /Opening a scene in the app needs the user's open Kurviq tab/,
      create: /Opening a scene/,
      save: /no open scene here/,
      read: /no open scene here/,
      edit: /no open scene here/,
      preview: /no open scene here/,
      "local-only": /Local-only scenes needs the user's open Kurviq tab/,
      "local-read": /Local-only/,
      "local-edit": /Local-only/,
      "local-save": /Local-only/,
      "short-link": /short_link needs the user's open Kurviq tab/,
      "conflict-info": /Sync conflicts/,
      "conflict-resolve": /Sync conflicts/,
      rename: /needs the user's open Kurviq tab/,
      delete: /needs the user's open Kurviq tab/,
      clone: /needs the user's open Kurviq tab/,
      "something-new": /"something-new" needs the user's open Kurviq tab/,
    };
    for (const [type, text] of Object.entries(refused)) {
      expect(serverTabRefusal({ type, name: "Plan" }), type).toMatch(text);
    }
    expect(serverTabRefusal(null)).toMatch(/needs the user's open Kurviq tab/);
  });

  it("refuses open: true and replace: true on any command", () => {
    expect(serverTabRefusal({ type: "clone", name: "A", to: "B", open: true })).toMatch(/^open: true needs/);
    expect(serverTabRefusal({ type: "flush", name: "A", open: true })).toMatch(/^open: true needs/);
    expect(serverTabRefusal({ type: "local-save", name: "A", json: "{}", replace: true, open: false })).toMatch(/^replace: true needs/);
  });

  it("refuses a whole-scene replace (PUT on a version), other methods and other paths", () => {
    expect(serverTabRefusal({ type: "http", request: { method: "PUT", path: "/api/scenes/Plan", headers: { "X-Base-Md5": "12" } } })).toMatch(/Replacing a whole scene/);
    expect(serverTabRefusal({ type: "http", request: { method: "PUT", path: "/api/scenes/Plan" } })).toMatch(/Replacing a whole scene/);
    expect(serverTabRefusal({ type: "http", request: { method: "PATCH", path: "/api/scenes/Plan" } })).toBe("PATCH is not served here.");
    expect(serverTabRefusal({ type: "http", request: { method: "POST", path: "/api/scenes/Plan" } })).toBe("POST is not served here.");
    expect(serverTabRefusal({ type: "http", request: { method: "GET", path: "/api/agents" } })).toBe("Not a scenes request.");
    expect(serverTabRefusal({ type: "http" })).toBe("Not a scenes request.");
  });

  it("refuses a picture of the open canvas (view_scene without a name) and of a conflict", () => {
    expect(serverTabRefusal({ type: "render" })).toMatch(/view_scene needs a scene name here/);
    expect(serverTabRefusal({ type: "render", region: { x: 0, y: 0, width: 1, height: 1 } })).toMatch(/view_scene needs a scene name/);
    expect(serverTabRefusal({ type: "render", sceneName: "Plan", conflict: { name: "Plan", side: "mine" } })).toMatch(/Sync conflicts/);
  });

  it("a mixed sequence: each command on its own (the allowed ones run, the others are refused)", () => {
    const batch = [
      { type: "flush", name: "Plan" },
      { type: "open", name: "Plan" },
      { type: "scene-edit", name: "Plan" },
      { type: "http", request: { method: "PUT", path: "/api/scenes/Plan", headers: { "X-Base-Md5": "3" } } },
      { type: "render", sceneName: "Plan" },
    ];
    expect(batch.map((command) => serverTabRefusal(command) === null)).toEqual([true, false, true, false, true]);
  });

  it("app_status says where the agent works", () => {
    expect(SERVER_TAB_INFO).toMatch(/^The user has no Kurviq tab open; you work on Kurviq's server on their own cloud scenes\. Nobody watches; they see your changes when they open the scene\./);
  });
});
