// Kurviq's server tab never syncs (src/controller.ts, concept §4, A13): syncNow
// is a no-op centrally (agent edits, HTTP writes, scene notifications, focus
// and "online" all call it), and startSync starts no polling. The same
// controller in a user's tab syncs as before.
import { describe, expect, it } from "vitest";

import { controllerHarness, el, sceneJson, syncedScene } from "./controllerHarness";

describe("the server tab's controller", () => {
  it("syncNow asks the home nothing, from any caller", async () => {
    const harness = await controllerHarness({
      online: true,
      serverTab: true,
      setup: (parts) => {
        parts.drive.put("Elsewhere", sceneJson("Elsewhere", [el("a")]));
      },
    });
    const before = harness.drive.calls.length;
    await harness.controller.syncNow({ refresh: true });
    await harness.controller.syncNow();
    harness.window.fire("online");
    harness.window.fire("focus");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(harness.drive.calls).toHaveLength(before);
    // nothing of the home came into the browser
    expect(harness.controller.getState().list.some((item: { name: string | null }) => item.name === "Elsewhere")).toBe(false);
  });

  it("startSync starts no polling", async () => {
    const harness = await controllerHarness({ online: true, serverTab: true });
    harness.controller.startSync();
    expect(harness.controller.timers).toEqual([]);
  });

  it("a user's tab still syncs", async () => {
    const harness = await controllerHarness({ online: true, setup: (parts) => syncedScene(parts, "Plan", [el("a")]) });
    const before = harness.drive.calls.length;
    await harness.controller.syncNow({ refresh: true });
    expect(harness.drive.calls.length).toBeGreaterThan(before);
  });
});
