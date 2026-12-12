// liveDoc.boundGroups: bound elements stay in one group, also for very large groups
// (found in the confirmation review: the recursive union-find overflowed the stack
// for a frame with about 10,000 children).
import { describe, expect, it } from "vitest";

import { boundGroups } from "../src/online/liveDoc";

import type { LiveChange } from "../src/online/liveDoc";

const change = (el: Record<string, unknown>): LiveChange => ({ el }) as unknown as LiveChange;

describe("boundGroups", () => {
  it("keeps a container with its text and leaves others apart", () => {
    const groups = boundGroups([
      change({ id: "box", boundElements: [{ id: "label" }] }),
      change({ id: "other" }),
      change({ id: "label", containerId: "box" }),
    ]);
    expect(groups.map((group) => group.map((c) => c.el.id))).toEqual([["box", "label"], ["other"]]);
  });

  it("puts a frame with 20,000 children in one group without overflowing the stack", () => {
    const children = Array.from({ length: 20_000 }, (_, i) => change({ id: `c${i}`, frameId: "frame" }));
    const groups = boundGroups([...children, change({ id: "frame" })]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveLength(20_001);
  });
});
