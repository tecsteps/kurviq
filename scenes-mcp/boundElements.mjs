// An element's `boundElements` (the arrows and texts bound to it) as a set
// that several people change at once: a change is what it added and removed
// against the version it was based on, applied on top of whatever the element
// has now. So two people binding an arrow to the same shape at the same time
// keep both bindings. Used by the live room's per-property rebase
// (online/server/src/room/core.ts) and the tab's side of it
// (scenes-plugin/src/online/liveDoc.ts).

const idOf = (item) => (item && typeof item === "object" && typeof item.id === "string" ? item.id : null);

const listOf = (value) => (Array.isArray(value) ? value.filter((item) => idOf(item) !== null) : []);

/** what `after` added to and removed from `before` (both boundElements lists) */
export const boundDelta = (before, after) => {
  const was = new Map(listOf(before).map((item) => [idOf(item), item]));
  const now = new Map(listOf(after).map((item) => [idOf(item), item]));
  return {
    add: [...now.values()].filter((item) => JSON.stringify(was.get(idOf(item))) !== JSON.stringify(item)),
    remove: [...was.keys()].filter((id) => !now.has(id)),
  };
};

/** `current` with a delta applied (null: none left, as Excalidraw writes it) */
export const applyBound = (current, delta) => {
  const next = new Map(listOf(current).map((item) => [idOf(item), item]));
  for (const id of Array.isArray(delta?.remove) ? delta.remove : []) {
    next.delete(id);
  }
  for (const item of listOf(delta?.add)) {
    next.set(idOf(item), item);
  }
  return next.size ? [...next.values()] : null;
};
